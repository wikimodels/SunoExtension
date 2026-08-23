/**
 * content.js — Основная логика автоматизации на странице suno.com
 *
 * Отвечает за:
 * - Поиск полей ввода и кнопок на странице (по атрибутам/placeholder)
 * - Заполнение полей через React Native Setter (обход React SyntheticEvent)
 * - Последовательный обход массива треков с паузами
 * - Обратный отсчёт между генерациями
 * - Отправку обновлений статуса обратно в popup.js
 */

// ─── Состояние ────────────────────────────────────────────────────────────────

/** Флаг прерывания цикла (устанавливается командой STOP_GENERATION) */
let stopRequested = false;

// ─── Cloudflare Turnstile guard ───────────────────────────────────────────────

/**
 * Ищет видимый iframe проверки Cloudflare Turnstile.
 * @returns {DOMRect|null} прямоугольник фрейма или null
 */
function findCfFrame() {
  const frames = Array.from(document.querySelectorAll('iframe'))
    .filter((f) => /challenges\.cloudflare\.com/.test(f.src || ''));
  for (const f of frames) {
    const r = f.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) continue;
    const st = getComputedStyle(f);
    if (st.display === 'none' || st.visibility === 'hidden') continue;
    return r;
  }
  return null;
}

/**
 * Один доверенный клик (через chrome.debugger в background.js) по чекбоксу.
 * @returns {Promise<boolean>} дошёл ли клик
 */
function trustedClick(x, y) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ action: 'TRUSTED_CLICK', x, y }, (ans) => {
        void chrome.runtime.lastError;
        resolve(!!(ans && ans.ok));
      });
    } catch (_) {
      resolve(false);
    }
  });
}

/**
 * Живёт, пока на странице висит Turnstile. Кликает «по-человечески»,
 * если долго не проходит — просит решить вручную, но продолжает ждать.
 * @param {string} label - метка текущего трека для статус-бара
 * @returns {Promise<boolean>} false если пользователь нажал Стоп
 */
async function guardTurnstile(label) {
  let attempts = 0;
  let manualAsked = false;
  while (findCfFrame()) {
    if (stopRequested) return false;
    attempts++;
    if (attempts <= 8) {
      sendToPopup({
        type: 'STATUS_UPDATE',
        text: `🛡️ ${label} — Cloudflare: жму «Verify» как живой (попытка ${attempts}/8)...`,
        state: 'cooling',
      });
      const r = findCfFrame();
      if (r) {
        const x = Math.round(r.left + 22 + Math.random() * 10);
        const y = Math.round(r.top + r.height / 2 + (Math.random() * 8 - 4));
        await trustedClick(x, y);
      }
    } else if (!manualAsked) {
      manualAsked = true;
      sendToPopup({
        type: 'STATUS_UPDATE',
        text: `🛡️ ${label} — сам не прошёл. Реши капчу руками — я продолжу сам.`,
        state: 'cooling',
      });
    }
    await sleep(2800 + Math.random() * 1700);
  }
  if (attempts > 0) {
    sendToPopup({ type: 'STATUS_UPDATE', text: `✅ ${label} — Cloudflare пройден, едем дальше`, state: 'running' });
    await sleep(600);
  }
  return true;
}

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
  element.dispatchEvent(new Event('input', { bubbles: true }));
  element.dispatchEvent(new Event('change', { bubbles: true }));
}

/**
 * Вставляет текст в Lexical Editor (contenteditable div на suno.com).
 *
 * Lexical хранит своё внутреннее состояние отдельно от DOM.
 * При изменении innerHTML MutationObserver Lexical сразу восстанавливает DOM —
 * поэтому innerHTML = '' не работает.
 *
 * Правильный подход — события, которые Lexical обрабатывает нативно:
 * 1. KeyboardEvent(ctrlKey + a) → Lexical обновляет СВОЁ внутреннее выделение на «всё»
 * 2. execCommand('insertText') → beforeinput event → Lexical заменяет выделение новым текстом
 *
 * @param {HTMLElement} element - div[data-lexical-editor="true"]
 * @param {string} value        - Текст для вставки
 */
async function setLexicalValueAsync(element, value) {
  // Нормализация для проверки совпадения контента:
  // убираем весь whitespace, т.к. Lexical innerText не добавляет пробелы
  // между параграфами, тогда как исходный текст содержит \n между ними.
  const norm = txt => (txt || '').trim().replace(/\s+/g, '').slice(0, 50);
  const targetNorm = norm(value);

  element.focus();
  await sleep(80);

  // ── Способ 1: Ctrl+A (KeyboardEvent) → insertText ─────────────────────────
  // execCommand('selectAll') обновляет только DOM selection.
  // KeyboardEvent(ctrlKey+a) триггерит Lexical's внутренний onKeyDown handler,
  // который вызывает $selectAll() и обновляет INTERNAL selection Lexical.
  // После этого insertText (через beforeinput) заменяет Lexical-выделение.
  element.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true, cancelable: true }));
  element.dispatchEvent(new KeyboardEvent('keyup',   { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true }));
  await sleep(80);

  let ok = false;
  try { ok = document.execCommand('insertText', false, value || ''); } catch (_) {}

  await sleep(200);
  if (ok && norm(element.innerText) === targetNorm) return;

  // ── Способ 2: Ctrl+A → Backspace → insertText ─────────────────────────────
  // Сначала удаляем через Backspace (Lexical удалит internal selection = всё),
  // потом вставляем в пустое поле.
  element.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true, cancelable: true }));
  await sleep(50);
  element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', code: 'Backspace', bubbles: true, cancelable: true }));
  element.dispatchEvent(new KeyboardEvent('keyup',   { key: 'Backspace', code: 'Backspace', bubbles: true }));
  await sleep(150);

  ok = false;
  try { ok = document.execCommand('insertText', false, value || ''); } catch (_) {}

  await sleep(200);
  if (ok && norm(element.innerText) === targetNorm) return;

  // ── Способ 3: Ctrl+A → ClipboardEvent paste ───────────────────────────────
  element.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true, cancelable: true }));
  await sleep(80);
  const dt = new DataTransfer();
  dt.setData('text/plain', value || '');
  dt.setData('text/html', (value || '').split('\n').map(l => `<p>${l || '<br>'}</p>`).join(''));
  element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  await sleep(200);
}

// ─── Поиск элементов на странице ─────────────────────────────────────────────
// Селекторы основаны на реальном DOM suno.com (проверено июль 2025)

/**
 * Ищет поле Lyrics.
 * Приоритет 1: новый Lexical Editor (contenteditable div, Suno июль 2025+),
 * fallback — старый textarea (до обновления Suno).
 * @returns {HTMLElement|null}
 */
function findLyricsField() {
  const lexical = document.querySelector('div[data-lexical-editor="true"]');
  if (lexical) return lexical;

  const byTestId = document.querySelector('textarea[data-testid="lyrics-textarea"]');
  if (byTestId) return byTestId;

  return Array.from(document.querySelectorAll('textarea')).find((el) =>
    /lyrics|instrumental/i.test(el.placeholder)
  ) || null;
}

/**
 * Ищет поле Negative Prompt («Exclude styles»).
 * @returns {HTMLInputElement|null}
 */
function findNegativePromptField() {
  return Array.from(document.querySelectorAll('input')).find((el) =>
    /exclude styles/i.test(el.placeholder)
  ) || null;
}

/**
 * Раскрывает панель «More Options», если она свёрнута.
 * @returns {Promise<void>}
 */
async function ensureMoreOptionsOpen() {
  const btn = Array.from(document.querySelectorAll('[role="button"]')).find((el) =>
    /more options/i.test(el.textContent)
  );
  if (!btn || btn.getAttribute('aria-expanded') === 'true') return;
  btn.click();
  await sleep(300);
}

/**
 * Ищет поле Style.
 * @returns {HTMLTextAreaElement|null}
 */
function findStyleField() {
  const byMaxLength = document.querySelector('textarea[maxlength="1000"]');
  if (byMaxLength) return byMaxLength;

  return [...document.querySelectorAll('input'), ...document.querySelectorAll('textarea')]
    .find((el) => /style of music/i.test(el.placeholder) || /^style/i.test(el.placeholder))
    || null;
}

/**
 * Ищет поле Song Title.
 * @returns {HTMLInputElement|null}
 */
function findTitleField() {
  return Array.from(document.querySelectorAll('input')).find((el) =>
    /song title/i.test(el.placeholder)
  ) || null;
}

/**
 * Ищет кнопку Create.
 * @returns {HTMLButtonElement|null}
 */
function findCreateButton() {
  const byAriaLabel = document.querySelector('button[aria-label="Create song"]');
  if (byAriaLabel) return byAriaLabel;

  return Array.from(document.querySelectorAll('button')).find((btn) =>
    /^create$/i.test(btn.textContent.trim())
  ) || null;
}

/**
 * Ждёт пока кнопка станет активной (не disabled).
 * @param {HTMLButtonElement} btn
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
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
 * @param {{lyrics: string, styles: string, songTitle: string, negativePrompt?: string}} song
 * @param {number} index  - Порядковый номер (0-based)
 * @param {number} total  - Общее количество треков
 * @returns {Promise<boolean>} true если успешно, false при ошибке
 */
async function processSong(song, index, total) {
  const label = `[${index + 1}/${total}] "${song.songTitle}"`;

  sendToPopup({ type: 'STATUS_UPDATE', text: `🎵 ${label} — поиск полей...`, state: 'running' });

  if (!(await guardTurnstile(label))) return false;

  const lyricsEl  = findLyricsField();
  const styleEl   = findStyleField();
  const titleEl   = findTitleField();
  const createBtn = findCreateButton();

  if (!lyricsEl) {
    sendToPopup({ type: 'GENERATION_ERROR', text: `Не удалось найти поле Lyrics.\nУбедитесь, что включён Custom Mode на suno.com/create` });
    return false;
  }
  if (!styleEl) {
    sendToPopup({ type: 'GENERATION_ERROR', text: `Не удалось найти поле Style.\nПроверьте, что сайт полностью загружен и включён Custom Mode.` });
    return false;
  }
  if (!titleEl) {
    sendToPopup({ type: 'GENERATION_ERROR', text: `Не удалось найти поле Title.\nПроверьте, что сайт полностью загружен.` });
    return false;
  }
  if (!createBtn) {
    sendToPopup({ type: 'GENERATION_ERROR', text: `Не удалось найти кнопку "Create".\nПроверьте, что страница полностью загружена.` });
    return false;
  }

  await ensureMoreOptionsOpen();
  if (stopRequested) return false;

  // ── Очистка полей ──────────────────────────────────────────────────────────
  sendToPopup({ type: 'STATUS_UPDATE', text: `🧹 ${label} — очистка полей...`, state: 'running' });
  setReactInputValue(titleEl, '');
  setReactInputValue(styleEl, '');

  const negativePromptEl = findNegativePromptField();
  if (negativePromptEl) setReactInputValue(negativePromptEl, '');

  await randomSleep(300, 600);
  if (stopRequested) return false;

  // ── Negative Prompt ────────────────────────────────────────────────────────
  if (negativePromptEl) {
    sendToPopup({ type: 'STATUS_UPDATE', text: `🚫 ${label} — негативный промпт...`, state: 'running' });
    setReactInputValue(negativePromptEl, song.negativePrompt || '');
    await randomSleep(300, 600);
    if (stopRequested) return false;
  }

  // ── Lyrics ─────────────────────────────────────────────────────────────────
  sendToPopup({ type: 'STATUS_UPDATE', text: `✍️ ${label} — вставка текста...`, state: 'running' });
  if (lyricsEl.contentEditable === 'true') {
    await setLexicalValueAsync(lyricsEl, song.lyrics || '');
  } else {
    setReactInputValue(lyricsEl, song.lyrics || '');
  }

  await randomSleep(500, 1000);
  if (stopRequested) return false;

  // ── Style ──────────────────────────────────────────────────────────────────
  sendToPopup({ type: 'STATUS_UPDATE', text: `🎸 ${label} — стиль...`, state: 'running' });
  setReactInputValue(styleEl, song.styles || '');
  await randomSleep(500, 1000);
  if (stopRequested) return false;

  // ── Title ──────────────────────────────────────────────────────────────────
  sendToPopup({ type: 'STATUS_UPDATE', text: `🏷️ ${label} — название...`, state: 'running' });
  setReactInputValue(titleEl, song.songTitle || '');
  await randomSleep(500, 1000);
  if (stopRequested) return false;

  // ── Create ─────────────────────────────────────────────────────────────────
  if (!(await guardTurnstile(label))) return false;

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
 * Обратный отсчёт паузы между треками.
 * @param {number} index
 * @param {number} total
 * @param {number} cooldownSeconds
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
 * @param {boolean} fastMode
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

    sendToPopup({ type: 'PROGRESS_UPDATE', current: i, total });

    const success = await processSong(songs[i], i, total);
    if (!success) return;

    const isLastSong = i === total - 1;

    if (!isLastSong) {
      if (fastMode) {
        await cooldown(i, total, (i + 1) % 10 === 0 ? 30 : 5);
      } else {
        await cooldown(i, total, 30);
      }
      if (stopRequested) {
        sendToPopup({ type: 'GENERATION_STOPPED', current: i + 1, total });
        return;
      }
    }

    sendToPopup({ type: 'PROGRESS_UPDATE', current: i + 1, total });
  }

  sendToPopup({ type: 'GENERATION_COMPLETE', total });
}

// ─── Слушатель сообщений от popup.js ─────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.action === 'START_GENERATION') {
    startGeneration(message.songs, message.fastMode);
    sendResponse({ ok: true });
  }

  if (message.action === 'STOP_GENERATION') {
    stopRequested = true;
    sendResponse({ ok: true });
  }

  return true;
});
