// MV3 can suspend the worker as soon as opening the consent tab closes the
// popup. Keep only the pending handoff in browser-session (not disk-backed)
// storage, and register both completion events at module load.
import { spotifyError } from './spotify-http.js';

const KEY = 'spotify_pending_pkce';
const LIFETIME_MS = 15 * 60_000;
const cancelled = () => spotifyError('auth_cancelled', 'Spotify sign-in was cancelled.');
const superseded = () => spotifyError('auth_superseded', 'This Spotify sign-in was replaced.');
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
  const observers = new Set(), callbacks = new Set();
  let gate = Promise.resolve(), intent = 0, login = null, waiter = null;

  // Serialize updates to the single pending record, but never hold this lock
  // while a user consents or while contacting Accounts.
  function serial(fn) {
    const result = gate.then(fn);
    gate = result.catch(() => {});
    return result;
  }
  function check(epoch, version) {
    if (epoch !== accountEpoch() || version !== intent) throw superseded();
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
      clearTimeout(w.expiryTimer);
      if (result.ok) w.resolve(token); else w.reject(result.error);
    }
    notify(result); // never include a code, verifier, or token in UI notifications
  }
  function cancel() {
    intent++; login = null;
    if (waiter) { clearTimeout(waiter.expiryTimer); waiter.reject(superseded()); waiter = null; }
    return serial(() => chrome.storage.session?.remove(KEY));
  }

  // Both events claim the same session record. Record navigation candidates
  // synchronously, so a matching return already delivered while close awaits
  // storage wins. Once the removal completes, a later event cannot revive it.
  async function finishTab(tabId, closed = false) {
    const epoch = accountEpoch(), version = intent;
    const claim = await serial(async () => {
      const area = chrome.storage.session;
      if (!area || version !== intent) return;
      const record = (await area.get(KEY))[KEY];
      if (!record || record.tabId !== tabId) return;
      const matching = () => {
        for (const c of callbacks) if (c.tabId === tabId && c.state === record.state && c.version === version) return c;
      };
      if (!closed && !matching() && Date.now() < record.expiresAt) {
        // A malformed return must not destroy a valid subsequent redirect,
        // or leave this warm worker's waiting UI disabled indefinitely.
        if (waiter?.state === record.state && waiter.expiryTimer == null) {
          waiter.expiryTimer = setTimeout(() => finishTab(tabId).catch(() => {}), record.expiresAt - Date.now());
        }
        return;
      }
      await area.remove(KEY); // a duplicate lifecycle event cannot exchange the code twice
      return {record, callback:matching()};
    });
    if (!claim) return;
    const {record, callback} = claim;
    try {
      check(epoch, version);
      if (Date.now() >= record.expiresAt) throw spotifyError('auth_cancelled', 'Spotify sign-in timed out. Try again.');
      if (!callback) throw cancelled();
      if (!closed) chrome.tabs.remove(tabId).catch(() => {});
      if (callback.denied) throw spotifyError('auth_cancelled', 'Spotify authorization was not granted.');
      if (await clientId() !== record.clientId) throw cancelled();
      const token = await exchange(record, callback.code, () => check(epoch, version));
      if (version === intent) settle(record, {ok:true}, token);
    } catch (error) {
      // Explicit logout/client change owns its UI, not a stale callback.
      if (version === intent && error.code !== 'auth_superseded') settle(record, {ok:false, error});
    }
  }
  async function onNavigate({tabId, frameId, url}) {
    if (frameId !== 0) return;
    let dest;
    try { dest = new URL(url); } catch { return; }
    if (dest.origin !== redirect.origin || dest.pathname !== redirect.pathname || dest.username || dest.password || dest.hash) return;
    const params = dest.searchParams;
    const [states, codes, errors] = ['state','code','error'].map(key => params.getAll(key));
    const success = codes.length === 1 && !!codes[0] && errors.length === 0;
    const denied = errors.length === 1 && !!errors[0] && codes.length === 0;
    const callback = states.length === 1 && states[0] && (success || denied)
      ? {tabId, state:states[0], code:codes[0], denied, version:intent} : null;
    if (callback) callbacks.add(callback);
    try { await finishTab(tabId); }
    finally { callbacks.delete(callback); }
  }
  // OAuth may arrive as a new navigation, a committed redirect, or a
  // failed final loopback load (we never bind a local HTTP listener).
  const callbackFilter = { url: [{ schemes: [redirect.protocol.slice(0, -1)], hostEquals: redirect.hostname,
    ports: [Number(redirect.port)], pathEquals: redirect.pathname }] };
  for (const event of ['onBeforeNavigate', 'onCommitted', 'onErrorOccurred']) {
    chrome.webNavigation?.[event]?.addListener(details => { onNavigate(details).catch(() => {}); }, callbackFilter);
  }
  chrome.tabs?.onRemoved?.addListener(tabId => { finishTab(tabId, true).catch(() => {}); });

  async function launch(epoch, version) {
    const area = chrome.storage.session;
    if (!area) throw spotifyError('unavailable', 'Update your browser to use secure Spotify sign-in.');
    // An explicit new flow supersedes a previous worker's unfinished consent.
    // Enqueue that retirement before awaiting the Client ID or computing PKCE:
    // a later callback must not claim the old record under our new intent.
    await serial(async () => {
      check(epoch, version);
      const previous = (await area.get(KEY))[KEY];
      check(epoch, version);
      if (!previous) return;
      // The old tab may be in use for something else now. Invalidate only its consent record.
      await area.remove(KEY);
    });
    check(epoch, version);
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
