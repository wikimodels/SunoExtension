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

/**
 * Вставляет текст в Lexical Editor (contenteditable div).
 * Lexical не использует .value — вместо этого он слушает нативные
 * команды редактирования через beforeinput/input события.
 * Алгоритм: фокус → выделить всё → вставить новый текст.
 *
 * @param {HTMLElement} element - contenteditable div с data-lexical-editor
 * @param {string} value        - Текст для вставки (\n как разделитель строк)
 */
function setLexicalValue(element, value) {
  element.focus();
  // Выделяем весь текущий контент редактора
  document.execCommand('selectAll', false, null);
  // Вставляем новый текст — Lexical перехватывает это через beforeinput
  // и обновляет своё внутреннее состояние
  document.execCommand('insertText', false, value);
}

// ─── Поиск элементов на странице ─────────────────────────────────────────────
// Селекторы основаны на реальном DOM suno.com (проверено апрель 2025)

/**
 * Ищет textarea для Lyrics.
 * Приоритет: data-testid="lyrics-textarea" (надёжный атрибут от команды Suno),
 * fallback — поиск по placeholder.
 * @returns {HTMLTextAreaElement|null}
 */
function findLyricsField() {
  // Приоритет 1: Новый Lexical Editor (Suno, середина 2025)
  // contenteditable div с data-lexical-editor="true" и aria-label="Lyrics editor"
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
 * Ищет поле Style.
 * Реальный DOM (апрель 2025): <textarea maxlength="1000">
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

  // Ищем все нужные поля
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

  // ── Заполнение Lyrics ──────────────────────────────────────────────────────
  sendToPopup({ type: 'STATUS_UPDATE', text: `✍️ ${label} — вставка текста...`, state: 'running' });
  // Определяем тип редактора: Lexical (contenteditable div) или старый textarea
  if (lyricsEl.contentEditable === 'true') {
    setLexicalValue(lyricsEl, song.lyrics || '');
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
