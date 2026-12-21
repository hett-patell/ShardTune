// MV3 can suspend the worker as soon as opening the consent tab closes the
// popup. Keep only the pending handoff in browser-session (not disk-backed)
// storage, and register both completion events at module load.
import { spotifyError } from './spotify-http.js';

const KEY = 'spotify_pending_pkce';
const LIFETIME_MS = 15 * 60_000;
const cancelled = () => spotifyError('auth_cancelled', 'Spotify sign-in was cancelled.');
const invalid = message => spotifyError('invalid_request', message);
function randomHex(length) {
  return Array.from(crypto.getRandomValues(new Uint8Array(length)), b => b.toString(16).padStart(2, '0')).join('');
}
async function challenge(verifier) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(hash))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function createPKCEHandoff({ redirectUri, authorizeEndpoint, scope, clientId, accountEpoch, exchange }) {
  const redirect = new URL(redirectUri);
  const observers = new Set();
  let gate = Promise.resolve(), intent = 0, login = null, waiter = null;

  // Serialize updates to the single pending record, but never hold this lock
  // while a user consents or while contacting Accounts.
  function serial(fn) {
    const result = gate.then(fn);
    gate = result.catch(() => {});
    return result;
  }
  function check(epoch, version) {
    if (epoch !== accountEpoch() || version !== intent) throw cancelled();
  }
  function listen(fn) { observers.add(fn); return () => observers.delete(fn); }
  function notify(result) {
    for (const fn of observers) {
      try { Promise.resolve(fn(result)).catch(() => {}); } catch {}
    }
  }
  function settle(record, result, token) {
    if (waiter?.state === record.state) {
      const w = waiter; waiter = null;
      if (result.ok) w.resolve(token); else w.reject(result.error);
    }
    notify(result); // never include a code, verifier, or token in UI notifications
  }
  function cancel() {
    intent++; login = null;
    if (waiter) { waiter.reject(cancelled()); waiter = null; }
    return serial(() => chrome.storage.session?.remove(KEY));
  }

  // An accepted callback consumes the record before using the code. Even if
  // Chromium delivers the same navigation twice it cannot start two exchanges.
  async function take(tabId) {
    return serial(async () => {
      const area = chrome.storage.session;
      if (!area) return null;
      const record = (await area.get(KEY))[KEY];
      if (!record || record.tabId !== tabId) return null;
      await area.remove(KEY);
      return record;
    });
  }
  async function onNavigate(details) {
    if (details.frameId !== 0) return;
    let dest;
    try { dest = new URL(details.url); } catch { return; }
    if (dest.origin !== redirect.origin || dest.pathname !== redirect.pathname) return;
    const epoch = accountEpoch(), version = intent;
    const record = await take(details.tabId);
    if (!record) return;
    chrome.tabs.remove(details.tabId).catch(() => {});
    try {
      check(epoch, version);
      if (record.expiresAt <= Date.now()) throw cancelled();
      if (dest.searchParams.get('state') !== record.state) throw invalid('Spotify authorization state did not match.');
      if (dest.searchParams.has('error')) throw spotifyError('auth_cancelled', 'Spotify authorization was not granted.');
      const code = dest.searchParams.get('code');
      if (!code) throw invalid('Spotify did not return an authorization code.');
      if (await clientId() !== record.clientId) throw cancelled();
      const token = await exchange(record, code, () => check(epoch, version));
      settle(record, { ok: true }, token);
    } catch (error) {
      // Explicit logout/client change owns its UI, not a stale callback.
      if (version === intent) settle(record, { ok: false, error });
    }
  }
  async function onRemove(tabId) {
    const record = await take(tabId);
    if (record) settle(record, { ok: false, error: cancelled() });
  }
  // OAuth may arrive as a new navigation, a committed redirect, or a
  // failed final loopback load (we never bind a local HTTP listener).
  const callbackFilter = { url: [{ schemes: [redirect.protocol.slice(0, -1)], hostEquals: redirect.hostname,
    ports: [Number(redirect.port)], pathEquals: redirect.pathname }] };
  for (const event of ['onBeforeNavigate', 'onCommitted', 'onErrorOccurred']) {
    chrome.webNavigation?.[event]?.addListener(details => { onNavigate(details).catch(() => {}); }, callbackFilter);
  }
  chrome.tabs?.onRemoved?.addListener(tabId => { onRemove(tabId).catch(() => {}); });

  async function launch(epoch, version) {
    const area = chrome.storage.session;
    if (!area) throw spotifyError('unavailable', 'Update your browser to use secure Spotify sign-in.');
    const id = await clientId();
    if (!id) throw invalid('Client ID not configured.');
    const verifier = randomHex(64), state = randomHex(16);
    const params = new URLSearchParams({
      client_id: id, response_type: 'code', redirect_uri: redirectUri, scope, state,
      code_challenge_method: 'S256', code_challenge: await challenge(verifier)
    });
    let resolve, reject;
    const outcome = new Promise((res, rej) => { resolve = res; reject = rej; });
    outcome.catch(() => {}); // the tab may close before its initial update finishes
    await serial(async () => {
      check(epoch, version);
      // Never navigate to Accounts before its exact tab has been recorded.
      const tab = await chrome.tabs.create({ url: 'about:blank' });
      if (tab?.id == null) throw spotifyError('unavailable', 'Could not open the Spotify authorization tab.');
      try {
        check(epoch, version);
        waiter = { state, resolve, reject };
        await area.set({ [KEY]: { tabId: tab.id, state, verifier, clientId: id, expiresAt: Date.now() + LIFETIME_MS } });
        await chrome.tabs.update(tab.id, { url: authorizeEndpoint + '?' + params });
      } catch (error) {
        if (waiter?.state === state) waiter = null;
        await area.remove(KEY);
        chrome.tabs.remove(tab.id).catch(() => {});
        throw error;
      }
    });
    return outcome;
  }
  function start() {
    if (!login) {
      const flight = launch(accountEpoch(), ++intent).finally(() => { if (login === flight) login = null; });
      login = flight;
    }
    return login;
  }
  return { start, cancel, listen };
}
