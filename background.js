/**
 * background.js — Service Worker расширения Suno Batch Creator
 *
 * Отвечает за:
 * - Открытие Side Panel при клике на иконку расширения
 * - Включение панели только на вкладках suno.com
 */

// ─── Открытие Side Panel по клику на иконку ───────────────────────────────────

chrome.action.onClicked.addListener((tab) => {
  // Открываем боковую панель для текущей вкладки
  chrome.sidePanel.open({ tabId: tab.id });
});

// ─── Управление доступностью панели по вкладкам ───────────────────────────────

/**
 * Включаем Side Panel только на вкладках suno.com.
 * На остальных сайтах кнопка расширения будет неактивна.
 */
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;

  const isSunoTab = tab.url && (
    tab.url.includes('suno.com')
  );

  chrome.sidePanel.setOptions({
    tabId,
    path: 'popup.html',
    enabled: !!isSunoTab,
  });
});

// ─── Активация при переключении между вкладками ───────────────────────────────

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    const isSunoTab = tab.url && tab.url.includes('suno.com');

    chrome.sidePanel.setOptions({
      tabId,
      path: 'popup.html',
      enabled: !!isSunoTab,
    });
  } catch (_) {
    // Вкладка могла закрыться — игнорируем
  }
});

// ─── Доверенные клики (Cloudflare Turnstile) ─────────────────────────────────
// Синтетические JS-события (isTrusted=false) Turnstile видит насквозь.
// Единственный способ из расширения — реальные input-события через
// DevTools Protocol (chrome.debugger): для страницы они неотличимы от мыши.

const cdpSend = (tabId, method, params) =>
  new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params, (r) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(r);
    });
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Двигает курсор к цели по «человеческой» траектории и кликает.
 * @param {number} tabId
 * @param {number} x - целевой X (центр чекбокса)
 * @param {number} y - целевой Y
 */
async function trustedClick(tabId, x, y) {
  await new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, () => {
      if (chrome.runtime.lastError) {
        const m = chrome.runtime.lastError.message || '';
        // Уже отлаживается другим клиентом — всё равно попробуем через него
        if (/Another debugger|already attached/i.test(m)) resolve();
        else reject(new Error(m));
      } else resolve();
    });
  });

  try {
    // Стартуем из случайной точки рядом с целью — как рука после микродвижения
    let cx = x - (60 + Math.random() * 120);
    let cy = y + (Math.random() * 70 - 35);

    const steps = 4 + Math.floor(Math.random() * 3);
    for (let i = 1; i <= steps; i++) {
      cx += (x - cx) / (steps - i + 1);
      cy += (y - cy) / (steps - i + 1);
      await cdpSend(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: Math.round(cx),
        y: Math.round(cy),
      });
      await sleep(40 + Math.random() * 90);
    }

    // Финальная позиция с микро-джиттером
    const fx = Math.round(x + (Math.random() * 6 - 3));
    const fy = Math.round(y + (Math.random() * 4 - 2));
    await cdpSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: fx, y: fy });
    await sleep(80 + Math.random() * 120);

    await cdpSend(tabId, 'Input.dispatchMouseEvent', {
      type: 'mousePressed', x: fx, y: fy, button: 'left', clickCount: 1,
    });
    await sleep(50 + Math.random() * 90);
    await cdpSend(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: fx, y: fy, button: 'left', clickCount: 1,
    });
    return { ok: true };
  } finally {
    chrome.debugger.detach({ tabId }, () => { void chrome.runtime.lastError; });
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.action === 'TRUSTED_CLICK') {
    const tabId = msg.tabId || (sender.tab && sender.tab.id);
    if (!tabId) {
      sendResponse({ ok: false, error: 'no tab' });
      return;
    }
    trustedClick(tabId, msg.x, msg.y)
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
    return true; // async response
  }
});
