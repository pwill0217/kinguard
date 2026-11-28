// Kinguard extension: hands selected text, a picture, or the page's text to the Kinguard web app,
// where Firebase AI Logic runs. Text is passed through extension storage and a
// same-origin postMessage bridge, never through a URL.
const DEFAULT_APP_URL = 'https://kinguard-3e9fb.web.app/';
const MAX_CHARS = 8000;
const FRESH_MS = 2 * 60 * 1000;

async function appUrl() {
  const { appUrl } = await chrome.storage.sync.get('appUrl');
  return appUrl || DEFAULT_APP_URL;
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: 'kg-selection', title: 'Check with Kinguard', contexts: ['selection'] });
  chrome.contextMenus.create({ id: 'kg-image', title: 'Check this picture with Kinguard', contexts: ['image'] });
  chrome.contextMenus.create({ id: 'kg-page', title: 'Check this page with Kinguard', contexts: ['page'] });
});

async function pageText(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (max) => {
        const sel = String(window.getSelection() || '').trim();
        if (sel) return sel.slice(0, max);
        const main = document.querySelector('main, article, [role="main"]') || document.body;
        return `${document.title}\n${location.hostname}\n\n${main.innerText}`.slice(0, max);
      },
      args: [MAX_CHARS],
    });
    return res?.result || '';
  } catch {
    return '';
  }
}

async function handOff(text, image) {
  const clean = String(text || '').trim().slice(0, MAX_CHARS);
  if (!clean && !image) return;
  const url = await appUrl();
  await chrome.storage.session.set({ pending: { text: clean, image: image || null, origin: new URL(url).origin, at: Date.now() } });
  await chrome.tabs.create({ url });
}

// ---- Pictures (e.g. a screenshot of a scam text posted on a web page) ----
// We crop what is on screen with captureVisibleTab, which the click grants via activeTab,
// so the extension needs no access to other websites. The picture goes only to the Kinguard app,
// which reads it on-device first.

/** Find the picture on the page (by its address, or the largest one on screen), bring it into view, return its box. */
async function locateImage(tabId, srcUrl) {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId },
    func: async (src) => {
      const visibleArea = (el) => {
        const r = el.getBoundingClientRect();
        const w = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0));
        const h = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
        return w * h;
      };
      const imgs = [...document.images].filter((i) => i.naturalWidth > 40 && i.naturalHeight > 40);
      let el = src ? imgs.filter((i) => i.currentSrc === src || i.src === src).sort((a, b) => visibleArea(b) - visibleArea(a))[0] : null;
      if (!el) {
        el = imgs.sort((a, b) => visibleArea(b) - visibleArea(a))[0];
        if (!el) return null;
        const a = visibleArea(el);
        if (!src && (a < 200 * 200 || a < 0.12 * innerWidth * innerHeight)) return null; // no big picture: use the page text
      }
      const r0 = el.getBoundingClientRect();
      if (r0.top < 0 || r0.left < 0 || r0.bottom > innerHeight || r0.right > innerWidth) {
        el.scrollIntoView({ block: 'center', inline: 'center' });
        await new Promise((ok) => setTimeout(ok, 300));
      }
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height, vw: innerWidth, vh: innerHeight };
    },
    args: [srcUrl || null],
  });
  return res?.result || null;
}

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function captureImage(tab, box) {
  const shot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  const bmp = await createImageBitmap(await (await fetch(shot)).blob());
  const k = bmp.width / box.vw;
  const sx = Math.max(0, box.x) * k, sy = Math.max(0, box.y) * k;
  const sw = Math.min(box.vw, box.x + box.w) * k - sx, sh = Math.min(box.vh, box.y + box.h) * k - sy;
  if (sw < 20 || sh < 20) return null;
  const canvas = new OffscreenCanvas(Math.round(sw), Math.round(sh));
  canvas.getContext('2d').drawImage(bmp, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return `data:image/png;base64,${toBase64(await blob.arrayBuffer())}`;
}

async function checkPicture(tab, srcUrl) {
  try {
    const box = await locateImage(tab.id, srcUrl);
    if (!box) return false;
    const image = await captureImage(tab, box);
    if (!image) return false;
    await handOff('', image);
    return true;
  } catch (e) {
    console.warn('Kinguard: could not capture the picture', e);
    return false;
  }
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'kg-selection') return handOff(info.selectionText);
  if (info.menuItemId === 'kg-image' && tab?.id) return checkPicture(tab, info.srcUrl);
  if (info.menuItemId === 'kg-page' && tab?.id) return handOff(await pageText(tab.id));
});

// Toolbar button: highlighted text wins; otherwise a big picture on screen; otherwise the page's text.
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.id) return;
  const text = await pageText(tab.id);
  const [sel] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => String(window.getSelection() || '').trim().length > 0 }).catch(() => [{}]);
  if (!sel?.result && (await checkPicture(tab, null))) return;
  handOff(text);
});

// The bridge content script asks for the pending text. Only the configured
// Kinguard origin can receive it, and only once.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type !== 'kinguard:pull') return;
  (async () => {
    const { pending } = await chrome.storage.session.get('pending');
    const senderOrigin = sender.origin || (sender.url ? new URL(sender.url).origin : '');
    if (pending && pending.origin === senderOrigin && Date.now() - pending.at < FRESH_MS) {
      await chrome.storage.session.remove('pending');
      sendResponse({ text: pending.text, image: pending.image });
    } else {
      sendResponse({ text: null, image: null });
    }
  })();
  return true;
});
