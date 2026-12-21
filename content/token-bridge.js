(function () {
  const TOKEN_RE = /^[A-Za-z0-9._~+/=-]{20,4096}$/;
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(24)), byte =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  let lastToken = null;

  if (document.documentElement) {
    document.documentElement.setAttribute('data-shardtune-nonce', nonce);
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    if (event.origin !== window.location.origin) return;
    if (!event.data || event.data.type !== '__SHARDTUNE_TOKEN__') return;
    if (event.data.nonce !== nonce) return;
    if (typeof event.data.token !== 'string' || !TOKEN_RE.test(event.data.token)) return;
    if (event.data.token === lastToken) return;

    lastToken = event.data.token;
    chrome.storage.local.set({
      shardtune_web_token: event.data.token,
      shardtune_web_token_ts: Date.now()
    });
  });
})();
