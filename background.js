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
