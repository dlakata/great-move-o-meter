// Service worker: creates the offscreen engine document and sets the toolbar
// badge. Content scripts send analysis requests straight to the engine page.
const OFFSCREEN_URL = 'offscreen.html';
let creating = null;

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  if (contexts.length) return;
  creating ??= chrome.offscreen
    .createDocument({
      url: OFFSCREEN_URL,
      reasons: ['WORKERS'],
      justification: 'Runs the Stockfish chess engine in a Web Worker.',
    })
    .finally(() => {
      creating = null;
    });
  await creating;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return;

  if (msg.type === 'ensureEngine') {
    ensureOffscreen().then(() => sendResponse({ ok: true }), (err) => sendResponse({ error: String(err?.message || err) }));
    return true;
  }

  if (msg.type === 'analyze') {
    ensureOffscreen()
      .then(() => chrome.runtime.sendMessage({ target: 'offscreen', type: 'analyze', payload: msg.payload }))
      .then(sendResponse, (err) => sendResponse({ error: String(err?.message || err) }));
    return true;
  }

  if (msg.type === 'badge' && sender.tab?.id != null) {
    const tabId = sender.tab.id;
    chrome.action.setBadgeText({ tabId, text: msg.text || '' });
    if (msg.color) chrome.action.setBadgeBackgroundColor({ tabId, color: msg.color });
    if (msg.color) chrome.action.setBadgeTextColor?.({ tabId, color: '#ffffff' });
  }
});
