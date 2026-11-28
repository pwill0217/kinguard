// Runs on candidate Kinguard origins. The background script only releases text or a picture
// to the origin the user configured, so other sites get nothing.
(() => {
  let text = null;
  let image = null;
  const post = () => (text || image) && window.postMessage({ source: 'kinguard-extension', type: 'check', text: text || '', image }, location.origin);
  chrome.runtime.sendMessage({ type: 'kinguard:pull' }, (res) => {
    if (chrome.runtime.lastError) return;
    text = res?.text || null;
    image = res?.image || null;
    post();
  });
  // If the app mounts after us, it announces itself and we re-send.
  window.addEventListener('message', (e) => {
    if (e.source === window && e.data?.source === 'kinguard-app' && e.data.type === 'ready') post();
  });
})();
