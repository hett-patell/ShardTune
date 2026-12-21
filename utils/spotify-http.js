// Shared Spotify transport for Accounts and Web API. No implicit network retries.
import * as storage from './storage.js';

export function spotifyError(code, message, fields = {}) {
  return Object.assign(new Error(message), { code }, fields);
}

export function requireInterest(signal) {
  if (signal?.aborted) throw spotifyError('cancelled', 'Playback read cancelled.');
}
export async function jsonOrNull(response) {
  try { return await response.json(); } catch { return null; }
}

function reasonIn(body, response) {
  const reason = body?.error?.reason ?? body?.reason;
  if (typeof reason === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(reason)) return reason;
  if (response.status === 403 && (/insufficient_scope/i.test(response.headers.get('WWW-Authenticate') || '') ||
      /insufficient.*scope/i.test(body?.error?.message || ''))) return 'INSUFFICIENT_SCOPE';
  return null;
}

export function responseError(response, body, oauth = false) {
  const status = response.status;
  const reason = reasonIn(body, response);
  const code = status >= 500 ? 'unavailable' : status === 403 ? 'forbidden' :
    status === 404 ? 'not_found' : 'request_failed';
  // Never echo an Accounts response body, which can contain grant details.
  const detail = !oauth && typeof body?.error?.message === 'string'
    ? body.error.message.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 180) : '';
  const message = reason === 'INSUFFICIENT_SCOPE' ? 'Reconnect Spotify to grant the required permission.' :
    (detail || (oauth ? 'Spotify authorization request failed.' : 'Spotify request failed.'));
  return spotifyError(code, message, { status, reason });
}

const COOLDOWN_KEY = 'spotify_rate_limit';
const DEFAULT_DELAY = 5000;
function retryDelay(header, now) {
  const value = header?.trim() || '';
  if (/^\d+$/.test(value)) {
    const ms = Number(value) * 1000;
    if (Number.isSafeInteger(now + ms)) return Math.max(1000, ms);
  }
  // Reject parseInt prefixes and ambiguous local dates. Spotify normally sends
  // delta-seconds; HTTP also permits a GMT date.
  if (/^[A-Za-z]{3}, .* GMT$/i.test(value)) {
    const time = Date.parse(value);
    if (Number.isFinite(time)) return Math.max(1000, time - now);
  }
  return DEFAULT_DELAY;
}

function featureFor(url, method = 'GET') {
  if (method !== 'GET') return 'other';
  const target = new URL(url);
  if (target.origin !== 'https://api.spotify.com') return 'other';
  switch (target.pathname) {
    case '/v1/me/player': return 'player';
    case '/v1/me/player/queue': return 'queue';
    case '/v1/me/library/contains': return 'saved';
    default: return 'other';
  }
}

function quotaPriority(info) {
  if (info.reason === 'QUOTA_EXCEEDED') return info.quotaScope === 'player' ? 3 : 2;
  return info.reason ? 1 : 0;
}

export function createSpotifyTransport() {
  let cooldown = null, hydrate = null, saves = Promise.resolve();
  function remaining() { return Math.max(0, (cooldown?.retryAt || 0) - Date.now()); }
  async function rateInfo() {
    if (!hydrate) {
      hydrate = storage.get(COOLDOWN_KEY).then(saved => {
        if (Number.isSafeInteger(saved?.retryAt)) cooldown = saved;
      }).catch(err => { hydrate = null; throw err; });
    }
    await hydrate;
    const ms = remaining();
    return ms > 0 ? { ...cooldown, retryAfterMs: ms } : null;
  }
  function rateError(info) {
    return spotifyError('rate_limited', 'Spotify is limiting requests.', { status: 429, ...info });
  }
  async function guard() {
    const info = await rateInfo();
    if (info) throw rateError(info);
  }
  async function request(url, options = {}, beforeSend) {
    await guard();
    beforeSend?.(); // an account may have disconnected while reading the persisted gate
    let response;
    try {
      const timeout = AbortSignal.timeout(15_000);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      response = await fetch(url, {
        cache: 'no-store', credentials: 'omit', redirect: 'error', ...options, signal
      });
    } catch (err) {
      requireInterest(options.signal);
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        throw spotifyError('unavailable', 'Spotify did not respond in time.');
      }
      throw spotifyError('offline', 'Could not reach Spotify. Check your connection.');
    }
    if (response.status === 429) {
      const body = await jsonOrNull(response);
      const now = Date.now();
      const active = remaining() > 0 ? cooldown : null;
      const quotaFeature = featureFor(url, options.method);
      const origin = {
        retryAt: now + retryDelay(response.headers.get('Retry-After'), now),
        reason: reasonIn(body, response),
        quotaScope: quotaFeature === 'player' ? 'player' : 'other',
        quotaFeature
      };
      // A gated request is not evidence that its own feature exhausted quota.
      // For overlapping responses, honor the longest deadline but keep a true
      // QUOTA_EXCEEDED report ahead of ordinary throttling (player first).
      const keepActive = active && (
        quotaPriority(active) > quotaPriority(origin) ||
        (quotaPriority(active) === quotaPriority(origin) && active.retryAt >= origin.retryAt)
      );
      cooldown = {
        ...(keepActive ? active : origin),
        retryAt: Math.max(active?.retryAt || 0, origin.retryAt)
      };
      // Chrome local storage survives MV3 worker eviction. Even if storage is
      // unavailable, keep the in-memory deadline and surface the actual 429.
      const record = cooldown;
      saves = saves.then(() => storage.set(COOLDOWN_KEY, record)).catch(() => {});
      await saves;
      // Direct responders must see their own feature/reason even if another
      // in-flight endpoint set the longer global cool-off.
      throw rateError({ ...origin, retryAt: cooldown.retryAt, retryAfterMs: remaining() });
    }
    return response;
  }
  return { request, rateInfo, remaining };
}
