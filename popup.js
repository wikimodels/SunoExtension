/**
 * popup.js — Логика Side Panel расширения Suno Batch Creator
 *
 * Отвечает за:
 * - Парсинг и валидацию JSON
 * - Передачу задач в content.js через chrome.tabs.sendMessage
 * - Приём обновлений статуса от content.js
 * - Управление UI (кнопки, статус, прогресс-бар)
 * Примечание: работает как Side Panel — не закрывается при клике мимо.
 */

// ─── Элементы UI ──────────────────────────────────────────────────────────────
const jsonInput    = document.getElementById('jsonInput');
const startBtn     = document.getElementById('startBtn');
const stopBtn      = document.getElementById('stopBtn');
const statusEl     = document.getElementById('status');
const statusDot    = document.getElementById('statusDot');
const progressBar  = document.getElementById('progressBar');
const progressWrap = document.getElementById('progressWrap');
const uploadBtn    = document.getElementById('uploadBtn');
const formatBtn    = document.getElementById('formatBtn');
const setTitleBtn  = document.getElementById('setTitleBtn');
const fileInput    = document.getElementById('fileInput');
const fastModeCheckbox = document.getElementById('fastModeCheckbox');
const extractBtn       = document.getElementById('extractBtn');

// ─── Форматирование JSON ──────────────────────────────────────────────────────

/**
 * Сворачивает реальные переносы строк внутри строковых значений обратно в \n.
 * Работает как со стандартным JSON (с \\n), так и с display-форматом
 * (реальные переносы внутри строк). Нужен перед JSON.parse().
 * @param {string} text
 * @returns {string} - валидный JSON
 */
function normalizeToJSON(text) {
  let result = '';
  let inString = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (!inString) {
      if (ch === '"') inString = true;
      result += ch;
    } else {
      if (ch === '\\') {
        // экранированный символ — оставляем как есть
        result += ch + (text[++i] || '');
      } else if (ch === '"') {
        inString = false;
        result += ch;
      } else if (ch === '\n') {
        // реальный перенос внутри строки → экранируем
        result += '\\n';
      } else if (ch === '\r') {
        // \r игнорируем
      } else {
        result += ch;
      }
    }
    i++;
  }
  return result;
}

/**
 * Форматирует JSON для отображения:
 * - красивые отступы (JSON.stringify null, 2)
 * - \n внутри строк → реальные переносы (читаемые lyrics)
 * Результат — НЕ валидный JSON, но human-friendly.
 * Перед JSON.parse() используй normalizeToJSON().
 * @param {string} raw - валидный JSON или display-формат
 * @returns {string}
 */
function formatForDisplay(raw) {
  const obj = JSON.parse(normalizeToJSON(raw));
  const jsonStr = JSON.stringify(obj, null, 2);
  // Заменяем \n внутри кавычек на реальные переносы
  return jsonStr.replace(/"((?:[^"\\]|\\.)*)"/g, (match, inner) => {
    return '"' + inner.replace(/\\n/g, '\n') + '"';
  });
}

/** Форматирует textarea и возвращает true если успешно. */
function formatJSON() {
  const raw = jsonInput.value.trim();
  if (!raw) return false;
  try {
    jsonInput.value = formatForDisplay(raw);
    return true;
  } catch {
    return false;
  }
}

// Кнопка "✨ Format"
formatBtn.addEventListener('click', () => {
  if (formatJSON()) {
    setStatus('✨ JSON отформатирован', 'success');
  } else {
    setStatus('❌ Невалидный JSON — проверьте синтаксис', 'error');
  }
});

// Автоформат при вставке (Ctrl+V)
jsonInput.addEventListener('paste', () => {
  setTimeout(formatJSON, 0);
});

// ─── Загрузка JSON-файла ──────────────────────────────────────────────────────

uploadBtn.addEventListener('click', () => fileInput.click());

fileInput.addEventListener('change', () => {
  const file = fileInput.files[0];
  if (!file) return;
  fileInput.value = '';

  const reader = new FileReader();
  reader.onload = (e) => {
    try {
      const text = e.target.result;
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed) || parsed.length === 0) {
        throw new Error('Файл должен содержать непустой массив []');
      }
      jsonInput.value = formatForDisplay(JSON.stringify(parsed));
      const n = parsed.length;
      const suffix = n === 1 ? '' : n < 5 ? 'а' : 'ов';
      setStatus(`✅ Загружено: ${file.name} · ${n} трек${suffix}`, 'success');
    } catch (err) {
      setStatus(`❌ Ошибка файла: ${err.message}`, 'error');
    }
  };
  reader.onerror = () => setStatus('❌ Не удалось прочитать файл', 'error');
  reader.readAsText(file, 'UTF-8');
});



// ─── Утилиты UI ───────────────────────────────────────────────────────────────

/**
 * Обновляет текст статуса и цвет индикатора.
 * @param {string} text    - Текст для отображения
 * @param {'idle'|'running'|'success'|'error'|'cooling'} state - Состояние
 */
function setStatus(text, state = 'idle') {
  statusEl.textContent = text;
  statusDot.className = `status-dot ${state}`;
}

/**
 * Обновляет прогресс-бар.
 * @param {number} current - Текущий индекс (1-based)
 * @param {number} total   - Общее количество
 */
function setProgress(current, total) {
  if (total === 0) return;
  const pct = Math.round((current / total) * 100);
  progressBar.style.width = `${pct}%`;
  progressWrap.style.display = 'block';
}

/** Сброс UI в исходное состояние */
function resetUI() {
  startBtn.disabled = false;
  stopBtn.disabled = true;
  progressWrap.style.display = 'none';
  progressBar.style.width = '0%';
}

// ─── Кнопка "Extract" ────────────────────────────────────────────────────────

extractBtn.addEventListener('click', async () => {
  let tab;
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!activeTab || !activeTab.url || !activeTab.url.includes('suno.com')) {
      setStatus('❌ Откройте вкладку suno.com/create', 'error');
      return;
    }
    tab = activeTab;
  } catch (err) {
    setStatus(`❌ Не удалось получить вкладку: ${err.message}`, 'error');
    return;
  }

  try {
    // Функция выполняется в контексте страницы (chrome.scripting).
    // Должна быть async — нужен await для ensureMoreOptionsOpen().
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async () => {
        // ── Поиск полей ───────────────────────────────────────────────────────
        function findTitle() {
          return Array.from(document.querySelectorAll('input')).find((el) =>
            /song title/i.test(el.placeholder)
          ) || null;
        }
        function findStyles() {
          const byMaxLength = document.querySelector('textarea[maxlength="1000"]');
          if (byMaxLength) return byMaxLength;
          return Array.from(document.querySelectorAll('input, textarea')).find((el) =>
            /style of music/i.test(el.placeholder) || /^style/i.test(el.placeholder)
          ) || null;
        }
        function findLyrics() {
          // Приоритет 1: Новый Lexical Editor (contenteditable div, Suno июль 2025+)
          const lexical = document.querySelector('div[data-lexical-editor="true"]');
          if (lexical) return lexical;
          // Fallback: старый textarea по data-testid
          const byTestId = document.querySelector('textarea[data-testid="lyrics-textarea"]');
          if (byTestId) return byTestId;
          return Array.from(document.querySelectorAll('textarea')).find((el) =>
            /lyrics|instrumental/i.test(el.placeholder)
          ) || null;
        }
        function findNegativePrompt() {
          // Поле «Exclude styles» находится в панели «More Options»
          return Array.from(document.querySelectorAll('input')).find((el) =>
            /exclude styles/i.test(el.placeholder)
          ) || null;
        }

        // ── Раскрываем «More Options» если свёрнута ───────────────────────────
        async function ensureMoreOptionsOpen() {
          const btn = Array.from(document.querySelectorAll('[role="button"]')).find((el) =>
            /more options/i.test(el.textContent)
          );
          if (!btn || btn.getAttribute('aria-expanded') === 'true') return;
          btn.click();
          // Ждём завершения анимации раскрытия
          await new Promise((resolve) => setTimeout(resolve, 300));
        }

        await ensureMoreOptionsOpen();

        // ── Чтение значений ───────────────────────────────────────────────────
        const titleEl          = findTitle();
        const stylesEl         = findStyles();
        const lyricsEl         = findLyrics();
        const negativePromptEl = findNegativePrompt();

        return {
          songTitle:      titleEl          ? titleEl.value.trim()          : '',
          styles:         stylesEl         ? stylesEl.value.trim()         : '',
          negativePrompt: negativePromptEl ? negativePromptEl.value.trim() : '',
          // Для Lexical (contenteditable) читаем innerText, для старого textarea — .value
          lyrics: lyricsEl
            ? (lyricsEl.contentEditable === 'true' ? lyricsEl.innerText.trim() : lyricsEl.value.trim())
            : '',
        };
      },
    });

    const raw = result.result;

    const data = {
      songTitle:      (raw.songTitle      || '').trim(),
      styles:         (raw.styles         || '').replace(/\s+/g, ' ').trim(),
      negativePrompt: (raw.negativePrompt || '').replace(/\s+/g, ' ').trim(),
      lyrics:         (raw.lyrics         || '').split('\n').map((l) => l.trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim(),
    };

    if (!data.songTitle && !data.styles && !data.lyrics && !data.negativePrompt) {
      setStatus('⚠️ Поля пусты — заполните их на странице', 'error');
      return;
    }

    const json = JSON.stringify([data], null, 2);
    jsonInput.value = formatForDisplay(json);
    setStatus(`✅ Извлечено: "${data.songTitle || '(без названия)'}"`, 'success');

    // Auto-copy to clipboard
    try {
      await navigator.clipboard.writeText(json);
    } catch (_) {}
  } catch (err) {
    setStatus(`❌ Ошибка извлечения: ${err.message}`, 'error');
  }
});

// ─── Кнопка "Set Title" ──────────────────────────────────────────────────────

setTitleBtn.addEventListener('click', async () => {
  let tab;
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!activeTab || !activeTab.url || !activeTab.url.includes('suno.com')) {
      setStatus('❌ Откройте вкладку suno.com/create', 'error');
      return;
    }
    tab = activeTab;
  } catch (err) {
    setStatus(`❌ Не удалось получить вкладку: ${err.message}`, 'error');
    return;
  }

  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        // 1. Ищем имя кавера (наиболее надежный способ - по атрибуту alt изображения кавера)
        const img = document.querySelector('img[alt^="Cover art for "]');
        let coverName = null;
        if (img) {
          coverName = img.getAttribute('alt').replace('Cover art for ', '').trim();
        }

        if (!coverName) {
          return { error: 'Кавер не найден на странице' };
        }

        // Очистка имени: удаляем любые символы, кроме букв и цифр в самом начале
        const cleanName = coverName.replace(/^[^a-zA-Zа-яА-ЯёЁ0-9]+/, '');

        // 2. Устанавливаем в поле Song Title
        function findTitleField() {
          return Array.from(document.querySelectorAll('input')).find((el) =>
            /song title/i.test(el.placeholder)
          ) || null;
        }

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

        const titleField = findTitleField();
        let updatedPage = false;
        if (titleField) {
          setReactInputValue(titleField, cleanName);
          updatedPage = true;
        }

        return { coverName: cleanName, updatedPage };
      },
    });

    const res = result.result;
    if (res.error) {
      setStatus(`❌ ${res.error}`, 'error');
      return;
    }

    const cleanName = res.coverName;

    // 3. Обновляем JSON, если он есть
    let updatedJson = false;
    const rawJson = jsonInput.value.trim();
    if (rawJson) {
      try {
        const parsed = JSON.parse(normalizeToJSON(rawJson));
        if (Array.isArray(parsed) && parsed.length > 0) {
          parsed.forEach(song => {
            song.songTitle = cleanName;
          });
          jsonInput.value = formatForDisplay(JSON.stringify(parsed));
          updatedJson = true;
        }
      } catch (e) {
        console.warn('JSON invalid, skip updating jsonInput');
      }
    }

    let statusMsg = `✅ Title: "${cleanName}"`;
    if (res.updatedPage && updatedJson) {
      statusMsg += ' (UI + JSON)';
    } else if (res.updatedPage) {
      statusMsg += ' (только UI)';
    } else if (updatedJson) {
      statusMsg += ' (только JSON)';
    } else {
      statusMsg += ' (поля не обновлены)';
    }
    
    setStatus(statusMsg, 'success');

  } catch (err) {
    setStatus(`❌ Ошибка: ${err.message}`, 'error');
  }
});

// ─── Логика запуска ────────────────────────────────────────────────────────────

startBtn.addEventListener('click', async () => {
  // 1. Парсинг JSON
  // normalizeToJSON сворачивает реальные переносы обратно в \n если текст был отформатирован
  let songs;
  try {
    songs = JSON.parse(normalizeToJSON(jsonInput.value.trim()));
    if (!Array.isArray(songs) || songs.length === 0) {
      throw new Error('JSON должен быть непустым массивом');
    }
  } catch (err) {
    setStatus(`❌ Ошибка JSON: ${err.message}`, 'error');
    return;
  }

  // 2. Находим вкладку suno.com
  // Важно: для Side Panel используем lastFocusedWindow, а не currentWindow —
  // потому что панель не является «текущим» окном в понимании Chrome.
  let tab;
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!activeTab || !activeTab.url || !activeTab.url.includes('suno.com')) {
      setStatus('❌ Откройте вкладку suno.com/create и попробуйте снова', 'error');
      return;
    }
    tab = activeTab;
  } catch (err) {
    setStatus(`❌ Не удалось получить вкладку: ${err.message}`, 'error');
    return;
  }

  // 3. Обновляем UI — запуск
  startBtn.disabled = true;
  stopBtn.disabled = false;
  setStatus(`🚀 Запуск... Всего треков: ${songs.length}`, 'running');
  setProgress(0, songs.length);

  // 4. Отправляем задачу в content.js
  try {
    await chrome.tabs.sendMessage(tab.id, {
      action: 'START_GENERATION',
      songs: songs,
      fastMode: fastModeCheckbox.checked,
    });
  } catch (err) {
    setStatus(`❌ Не удалось связаться со страницей: ${err.message}\nПерезагрузите вкладку suno.com и попробуйте снова.`, 'error');
    resetUI();
  }
});

// ─── Кнопка "Стоп" ────────────────────────────────────────────────────────────

stopBtn.addEventListener('click', async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab) {
      await chrome.tabs.sendMessage(tab.id, { action: 'STOP_GENERATION' });
    }
  } catch (_) { /* вкладка могла закрыться */ }

  setStatus('⏹ Остановлено пользователем', 'idle');
  resetUI();
});

// ─── Приём сообщений от content.js ───────────────────────────────────────────

chrome.runtime.onMessage.addListener((message) => {
  switch (message.type) {
    case 'STATUS_UPDATE':
      setStatus(message.text, message.state || 'running');
      break;

    case 'PROGRESS_UPDATE':
      setProgress(message.current, message.total);
      break;

    case 'GENERATION_COMPLETE':
      setStatus('✅ Все песни отправлены на генерацию!', 'success');
      setProgress(message.total, message.total);
      resetUI();
      break;

    case 'GENERATION_STOPPED':
      setStatus(`⏹ Остановлено на треке ${message.current}/${message.total}`, 'idle');
      resetUI();
      break;

    case 'GENERATION_ERROR':
      setStatus(`❌ Ошибка: ${message.text}`, 'error');
      resetUI();
      break;
  }
});
