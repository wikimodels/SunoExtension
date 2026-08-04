/**
 * content.js — Основная логика автоматизации на странице suno.com
 *
 * Отвечает за:
 * - Поиск полей ввода и кнопок на странице (по атрибутам/placeholder)
 * - Заполнение полей через React Native Setter (обход React SyntheticEvent)
 * - Последовательный обход массива треков с паузами
 * - Обратный отсчёт 30 сек между генерациями
 * - Отправку обновлений статуса обратно в popup.js
 */

// ─── Состояние ────────────────────────────────────────────────────────────────

/** Флаг прерывания цикла (устанавливается командой STOP_GENERATION) */
let stopRequested = false;

// ─── Утилиты ──────────────────────────────────────────────────────────────────

/**
 * Ждёт указанное количество миллисекунд.
 * @param {number} ms
 * @returns {Promise<void>}
 */
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

/**
 * Случайная пауза в диапазоне [min, max] мс.
 * @param {number} min
 * @param {number} max
 * @returns {Promise<void>}
 */
const randomSleep = (min, max) => sleep(Math.floor(Math.random() * (max - min + 1)) + min);

/**
 * Отправляет сообщение в popup (через chrome.runtime).
 * Безопасна при закрытом popup — Chrome просто проигнорирует ошибку.
 * @param {object} msg
 */
function sendToPopup(msg) {
  chrome.runtime.sendMessage(msg).catch(() => { /* popup закрыт — нормально */ });
}

/**
 * Устанавливает значение в React-контролируемый input/textarea минуя
 * SyntheticEvent wrapper, используя нативный сеттер через Object.getOwnPropertyDescriptor.
 *
 * @param {HTMLInputElement|HTMLTextAreaElement} element - Целевой DOM-элемент
 * @param {string} value - Новое значение
 */
function setReactInputValue(element, value) {
  const proto = Object.getPrototypeOf(element);
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  if (descriptor && descriptor.set) {
    descriptor.set.call(element, value);
  } else {
    element.value = value;
  }
  // Диспатчим событие input с bubbles:true — React слушает именно его
  element.dispatchEvent(new Event('input', { bubbles: true }));
  // Дополнительно диспатчим change для некоторых версий React
  element.dispatchEvent(new Event('change', { bubbles: true }));
}

async function setLexicalValueAsync(element, value) {
  element.focus();

  // ── Шаг 1: Очистка ──────────────────────────────────────────────────────────
  // execCommand('selectAll') работает на уровне document — Lexical его видит.
  // execCommand('insertText', false, '') атомарно заменяет весь контент
  // пустой строкой через механизм beforeinput, который Lexical и слушает.
  document.execCommand('selectAll', false, null);
  document.execCommand('insertText', false, '');
  await new Promise(r => setTimeout(r, 100));

  if (!value) return;

  // ── Шаг 2: Вставка нового текста ────────────────────────────────────────────
  // Способ 1: Paste через DataTransfer (Lexical поддерживает clipboard paste)
  const dt = new DataTransfer();
  dt.setData('text/plain', value);
  dt.setData('text/html', value.split('\n').map(line => `<p>${line || '<br>'}</p>`).join(''));

  element.dispatchEvent(new ClipboardEvent('paste', {
    clipboardData: dt, bubbles: true, cancelable: true,
  }));

  await new Promise(r => setTimeout(r, 150));
  if (element.innerText.trim().length >= value.trim().length) return;

  // Способ 2: InputEvent beforeinput (Lexical регистрирует обработчик именно на него)
  element.dispatchEvent(new InputEvent('beforeinput', {
    inputType: 'insertText', data: value, bubbles: true, cancelable: true,
  }));

  await new Promise(r => setTimeout(r, 150));
  if (element.innerText.trim().length >= value.trim().length) return;

  // Способ 3: execCommand insertText (самый прямой — генерирует beforeinput нативно)
  document.execCommand('selectAll', false, null);
  try { document.execCommand('insertText', false, value); } catch(e) {}

  await new Promise(r => setTimeout(r, 150));
  if (element.innerText.trim().length >= value.trim().length) return;

  // Способ 4: Прямое изменение DOM (последний резерв — Lexical может перезаписать)
  const html = value.split('\n').map(line =>
    `<p class="lyrics-paragraph" dir="ltr"><span data-lexical-text="true">${line || '<br>'}</span></p>`
  ).join('');
  element.innerHTML = html;
  element.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise(r => setTimeout(r, 150));
}

// ─── Поиск элементов на странице ─────────────────────────────────────────────
// Селекторы основаны на реальном DOM suno.com (проверено июль 2025)

/**
 * Ищет поле Lyrics.
 * Приоритет 1: новый Lexical Editor (contenteditable div, Suno июль 2025+),
 * fallback — старый textarea (до обновления Suno).
 * @returns {HTMLElement|null} - div[data-lexical-editor] или HTMLTextAreaElement
 */
function findLyricsField() {
  // Приоритет 1: Новый Lexical Editor (Suno, июль 2025+)
  // Уникальный атрибут data-lexical-editor="true" + contenteditable
  const lexical = document.querySelector('div[data-lexical-editor="true"]');
  if (lexical) return lexical;

  // Приоритет 2 (fallback): старый textarea по data-testid (до обновления Suno)
  const byTestId = document.querySelector('textarea[data-testid="lyrics-textarea"]');
  if (byTestId) return byTestId;

  // Приоритет 3: textarea по placeholder (самый общий fallback)
  return Array.from(document.querySelectorAll('textarea')).find((el) =>
    /lyrics|instrumental/i.test(el.placeholder)
  ) || null;
}

/**
 * Ищет поле Negative Prompt («Exclude styles»), скрытое в панели «More Options».
 * Реальный placeholder: «Exclude styles» (актуально на Suno, июль 2025).
 * @returns {HTMLInputElement|null}
 */
function findNegativePromptField() {
  return Array.from(document.querySelectorAll('input')).find((el) =>
    /exclude styles/i.test(el.placeholder)
  ) || null;
}

/**
 * Раскрывает панель «More Options», если она свёрнута.
 * Проверяет состояние по aria-expanded; кликает кнопку и ждёт 300 мс
 * чтобы анимация завершилась до поиска вложенных полей.
 * @returns {Promise<void>}
 */
async function ensureMoreOptionsOpen() {
  const btn = Array.from(document.querySelectorAll('[role="button"]')).find((el) =>
    /more options/i.test(el.textContent)
  );
  if (!btn || btn.getAttribute('aria-expanded') === 'true') return;
  btn.click();
  // Даём анимации раскрытия завершиться
  await new Promise((resolve) => setTimeout(resolve, 300));
}

/**
 * Ищет поле Style.
 * Реальный DOM (июль 2025): <textarea maxlength="1000">
 * Уникальный признак — maxlength="1000" (у Lyrics нет этого атрибута).
 * Placeholder содержит примеры жанров через запятую.
 * @returns {HTMLTextAreaElement|null}
 */
function findStyleField() {
  // Приоритет 1: textarea с maxlength="1000" — уникальный атрибут поля Styles
  const byMaxLength = document.querySelector('textarea[maxlength="1000"]');
  if (byMaxLength) return byMaxLength;

  // Fallback: ищем по ключевым словам в placeholder
  const allInputs = [
    ...document.querySelectorAll('input'),
    ...document.querySelectorAll('textarea'),
  ];
  return allInputs.find((el) =>
    /style of music/i.test(el.placeholder) ||
    /^style/i.test(el.placeholder)
  ) || null;
}

/**
 * Ищет поле Song Title.
 * Реальный placeholder: "Song Title (Optional)"
 * @returns {HTMLInputElement|null}
 */
function findTitleField() {
  return Array.from(document.querySelectorAll('input')).find((el) =>
    /song title/i.test(el.placeholder)
  ) || null;
}

/**
 * Ищет кнопку Create.
 * Реальный DOM (апрель 2025): aria-label="Create song"
 * Fallback — поиск по тексту кнопки.
 * @returns {HTMLButtonElement|null}
 */
function findCreateButton() {
  // Приоритет 1: aria-label — надёжный, не зависит от локализации текста
  const byAriaLabel = document.querySelector('button[aria-label="Create song"]');
  if (byAriaLabel) return byAriaLabel;

  // Fallback: по тексту содержимого кнопки
  return Array.from(document.querySelectorAll('button')).find((btn) =>
    /^create$/i.test(btn.textContent.trim())
  ) || null;
}

/**
 * Ждёт пока кнопка станет активной (не disabled).
 * Кнопка Create на Suno disabled пока поля пустые — React её включает
 * только после того как получит события input от заполненных полей.
 *
 * @param {HTMLButtonElement} btn - Кнопка для ожидания
 * @param {number} timeoutMs      - Максимальное время ожидания (мс)
 * @returns {Promise<boolean>}    - true если кнопка стала активной, false при таймауте
 */
async function waitForButtonEnabled(btn, timeoutMs = 3000) {
  const INTERVAL = 100;
  let elapsed = 0;
  while (btn.disabled && elapsed < timeoutMs) {
    await sleep(INTERVAL);
    elapsed += INTERVAL;
  }
  return !btn.disabled;
}

// ─── Основная логика генерации ────────────────────────────────────────────────

/**
 * Обрабатывает один трек: заполняет поля и нажимает Create.
 *
 * @param {{lyrics: string, styles: string, songTitle: string}} song
 * @param {number} index  - Порядковый номер (0-based)
 * @param {number} total  - Общее количество треков
 * @returns {Promise<boolean>} true если успешно, false при ошибке
 */
async function processSong(song, index, total) {
  const label = `[${index + 1}/${total}] "${song.songTitle}"`;

  sendToPopup({ type: 'STATUS_UPDATE', text: `🎵 ${label} — поиск полей...`, state: 'running' });

  // Ищем основные поля
  const lyricsEl  = findLyricsField();
  const styleEl   = findStyleField();
  const titleEl   = findTitleField();
  const createBtn = findCreateButton();

  // Проверяем наличие всех полей (Custom Mode должен быть включён)
  if (!lyricsEl) {
    sendToPopup({
      type: 'GENERATION_ERROR',
      text: `Не удалось найти поле Lyrics.\nУбедитесь, что включён Custom Mode на suno.com/create`,
    });
    return false;
  }
  if (!styleEl) {
    sendToPopup({
      type: 'GENERATION_ERROR',
      text: `Не удалось найти поле Style.\nПроверьте, что сайт полностью загружен и включён Custom Mode.`,
    });
    return false;
  }
  if (!titleEl) {
    sendToPopup({
      type: 'GENERATION_ERROR',
      text: `Не удалось найти поле Title.\nПроверьте, что сайт полностью загружен.`,
    });
    return false;
  }
  if (!createBtn) {
    sendToPopup({
      type: 'GENERATION_ERROR',
      text: `Не удалось найти кнопку "Create".\nПроверьте, что страница полностью загружена.`,
    });
    return false;
  }

  // ── Раскрытие «More Options» и заполнение Negative Prompt ─────────────────
  // Раскрываем панель (no-op если уже открыта или кнопка не найдена)
  await ensureMoreOptionsOpen();
  if (stopRequested) return false;

  // ── Очистка всех полей перед заполнением ────────────────────────────────────
  sendToPopup({ type: 'STATUS_UPDATE', text: `🧹 ${label} — очистка полей...`, state: 'running' });
  setReactInputValue(titleEl, '');
  setReactInputValue(styleEl, '');
  
  const negativePromptEl = findNegativePromptField();
  if (negativePromptEl) setReactInputValue(negativePromptEl, '');

  if (lyricsEl.contentEditable !== 'true') {
    setReactInputValue(lyricsEl, '');
  }
  
  await randomSleep(300, 600);
  if (stopRequested) return false;

  if (negativePromptEl) {
    sendToPopup({ type: 'STATUS_UPDATE', text: `🚫 ${label} — негативный промпт...`, state: 'running' });
    setReactInputValue(negativePromptEl, song.negativePrompt || '');
    await randomSleep(300, 600);
    if (stopRequested) return false;
  }

  // ── Заполнение Lyrics ──────────────────────────────────────────────────────
  sendToPopup({ type: 'STATUS_UPDATE', text: `✍️ ${label} — вставка текста...`, state: 'running' });
  // Определяем тип редактора: Lexical (contenteditable div) или старый textarea
  if (lyricsEl.contentEditable === 'true') {
    await setLexicalValueAsync(lyricsEl, song.lyrics || '');
  } else {
    setReactInputValue(lyricsEl, song.lyrics || '');
  }
  await randomSleep(500, 1000);
  if (stopRequested) return false;

  // ── Заполнение Style ───────────────────────────────────────────────────────
  sendToPopup({ type: 'STATUS_UPDATE', text: `🎸 ${label} — стиль...`, state: 'running' });
  setReactInputValue(styleEl, song.styles || '');
  await randomSleep(500, 1000);
  if (stopRequested) return false;

  // ── Заполнение Title ───────────────────────────────────────────────────────
  sendToPopup({ type: 'STATUS_UPDATE', text: `🏷️ ${label} — название...`, state: 'running' });
  setReactInputValue(titleEl, song.songTitle || '');
  await randomSleep(500, 1000);
  if (stopRequested) return false;

  // ── Ожидание и клик Create ────────────────────────────────────────────────
  // Кнопка Create изначально disabled — React включает её после обработки input-событий.
  // Ждём до 3 секунд пока кнопка станет активной.
  sendToPopup({ type: 'STATUS_UPDATE', text: `⏳ ${label} — ожидание кнопки...`, state: 'running' });
  const isEnabled = await waitForButtonEnabled(createBtn, 3000);

  if (!isEnabled) {
    sendToPopup({
      type: 'GENERATION_ERROR',
      text: `Кнопка Create осталась заблокированной.\nВозможно поля не заполнились корректно — проверьте Custom Mode.`,
    });
    return false;
  }

  sendToPopup({ type: 'STATUS_UPDATE', text: `🚀 ${label} — отправка!`, state: 'running' });
  createBtn.click();

  return true;
}

/**
 * Обратный отсчёт паузы 30 секунд между треками.
 * Отправляет обновления в popup каждую секунду.
 *
 * @param {number} index - Текущий (только завершённый) индекс (0-based)
 * @param {number} total - Общее кол-во треков
 */
async function cooldown(index, total, cooldownSeconds = 30) {
  for (let remaining = cooldownSeconds; remaining > 0; remaining--) {
    if (stopRequested) return;
    sendToPopup({
      type: 'STATUS_UPDATE',
      text: `❄️ Остываем [${index + 1}/${total}]... осталось ${remaining} сек.`,
      state: 'cooling',
    });
    await sleep(1000);
  }
}

/**
 * Главная функция: последовательно генерирует все треки из массива.
 * @param {Array<{lyrics: string, styles: string, songTitle: string}>} songs
 */
async function startGeneration(songs, fastMode = false) {
  stopRequested = false;
  const total = songs.length;

  sendToPopup({ type: 'STATUS_UPDATE', text: `🎶 Начинаем генерацию ${total} треков...`, state: 'running' });

  for (let i = 0; i < total; i++) {
    if (stopRequested) {
      sendToPopup({ type: 'GENERATION_STOPPED', current: i + 1, total });
      return;
    }

    // Обновляем прогресс-бар
    sendToPopup({ type: 'PROGRESS_UPDATE', current: i, total });

    // Обрабатываем один трек
    const success = await processSong(songs[i], i, total);
    if (!success) return; // ошибка уже отправлена в popup

    // После последнего трека пауза не нужна
    const isLastSong = i === total - 1;

    if (!isLastSong) {
      if (fastMode) {
        if ((i + 1) % 10 === 0) {
          await cooldown(i, total, 30);
        } else {
          await cooldown(i, total, 5);
        }
      } else {
        await cooldown(i, total, 30);
      }
      if (stopRequested) {
        sendToPopup({ type: 'GENERATION_STOPPED', current: i + 1, total });
        return;
      }
    }

    // Обновляем прогресс после успешного завершения трека
    sendToPopup({ type: 'PROGRESS_UPDATE', current: i + 1, total });
  }

  // Всё готово
  sendToPopup({ type: 'GENERATION_COMPLETE', total });
}

// ─── Слушатель сообщений от popup.js ─────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.action === 'START_GENERATION') {
    // Запускаем асинхронно, не блокируем обработчик
    startGeneration(message.songs, message.fastMode);
    sendResponse({ ok: true });
  }

  if (message.action === 'STOP_GENERATION') {
    stopRequested = true;
    sendResponse({ ok: true });
  }

  // Возвращаем true чтобы сигнализировать async-ответ (Chrome требует)
  return true;
});
