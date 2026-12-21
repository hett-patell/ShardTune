// Shared Spotify transport for Accounts and Web API. No implicit network retries.
import * as storage from './storage.js';

export function spotifyError(code, message, fields = {}) {
  return Object.assign(new Error(message), { code }, fields);
}

export function requireInterest(signal) {
  if (signal?.aborted) throw spotifyError('cancelled', 'Playback read cancelled.');
}
// Spotify documents this exact plain-text Web API denial under User Management.
// Do not infer an allowlist or subscription problem from arbitrary error prose.
const allowlistHint = value => typeof value === 'string' &&
  /^Check settings on https:\/\/developer\.spotify\.com\/dashboard, the user may not be registered\.?$/i.test(value.trim());

export async function jsonOrNull(response) {
  try {
    if (response.status === 403) {
      const text = await response.text();
      return allowlistHint(text) ? {error:{reason:'USER_NOT_REGISTERED'}} : JSON.parse(text);
    }
    return await response.json();
  } catch { return null; }
}

function reasonIn(body, response) {
  const reason = body?.error?.reason ?? body?.reason;
  if (typeof reason === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(reason)) return reason;
  if (response.status === 403) {
    if (allowlistHint(body?.error?.message) || allowlistHint(body)) return 'USER_NOT_REGISTERED';
    if (/(?:^Bearer\s+|,\s*)error\s*=\s*(?:"insufficient_scope"|insufficient_scope)(?=\s*(?:,|$))/i.test(response.headers.get('WWW-Authenticate') || '') ||
        /^insufficient (?:client )?scope\.?$/i.test(body?.error?.message || '')) return 'INSUFFICIENT_SCOPE';
  }
  return null;
}

export function responseError(response, body, oauth = false) {
  const status = response.status;
  const reason = oauth ? null : reasonIn(body, response);
  const code = status >= 500 ? 'unavailable' : status === 403 ? (oauth ? 'authorization_forbidden' : 'forbidden') :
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

// Personal quota buckets are unpublished. Block the observed endpoint, not a
// guessed group. Only stable route names belong in storage, never URLs, IDs or queries.
const WEB = 'web-api', ACCOUNTS = 'accounts', ENDPOINT = 'endpoint', LEGACY = 'legacy';
const FEATURES = new Map(Object.entries({
  'GET /v1/me/player':'player', 'PUT /v1/me/player':'transfer',
  'GET /v1/me/player/queue':'queue', 'POST /v1/me/player/queue':'add-to-queue',
  'GET /v1/me/player/devices':'devices', 'GET /v1/me/library/contains':'saved',
  'PUT /v1/me/library':'save', 'DELETE /v1/me/library':'remove',
  'GET /v1/me/playlists':'playlists', 'GET /v1/search':'search',
  'PUT /v1/me/player/play':'play', 'PUT /v1/me/player/pause':'pause',
  'POST /v1/me/player/next':'next', 'POST /v1/me/player/previous':'previous',
  'PUT /v1/me/player/seek':'seek', 'PUT /v1/me/player/volume':'volume',
  'PUT /v1/me/player/shuffle':'shuffle', 'PUT /v1/me/player/repeat':'repeat',
}));
const knownFeatures = new Set([...FEATURES.values(), 'playlist-items']);
function routeFor(url, method = 'GET') {
  const target = new URL(url);
  method = method.toUpperCase(); // Fetch normalizes standard method names on the wire.
  if (target.origin === 'https://accounts.spotify.com') return {service:ACCOUNTS, feature:'authorization'};
  if (target.origin !== 'https://api.spotify.com') throw spotifyError('invalid_request', 'Unknown Spotify service.');
  const feature = method === 'GET' && /^\/v1\/playlists\/[^/]+\/items$/.test(target.pathname) ? 'playlist-items' :
    FEATURES.get(method + ' ' + target.pathname);
  return {service:WEB, feature:feature ?? null};
}
function gateKey(record) {
  return record.limitScope === ENDPOINT ? ENDPOINT + ':' + record.quotaFeature : record.limitScope;
}

export function createSpotifyTransport() {
  const gates = new Map();
  let hydrate, saves = Promise.resolve();
  function remember(record) {
    const key = gateKey(record);
    const previous = gates.get(key);
    if (!previous || previous.retryAt <= record.retryAt) gates.set(key, record);
  }
  function restore(saved) {
    const now = Date.now();
    if (saved?.version === 2 && Array.isArray(saved.gates)) {
      for (const item of saved.gates) {
        if (!Number.isSafeInteger(item?.retryAt) || item.retryAt <= now) continue;
        if (item.limitScope === ENDPOINT ? knownFeatures.has(item.quotaFeature) :
            [WEB, ACCOUNTS, LEGACY].includes(item.limitScope)) remember(item);
      }
    } else if (Number.isSafeInteger(saved?.retryAt) && saved.retryAt > now) {
      // Older workers merged concurrent limits from both services. The original
      // scope is unknowable: preserve that single deadline until it expires,
      // without turning a waiting endpoint into the source of a quota error.
      remember({limitScope:LEGACY, quotaScope:'other', quotaFeature:'unknown', reason:null, retryAt:saved.retryAt});
      if (saved.reason === 'QUOTA_EXCEEDED' && ['player','queue','saved'].includes(saved.quotaFeature)) {
        remember({...saved, limitScope:ENDPOINT});
      }
    }
  }
  function matching(route, now = Date.now()) {
    // Specific quota evidence takes precedence for this exact endpoint (so its
    // passive reads stop), while the longest *applicable* deadline is honored.
    const keys = [LEGACY, route.service];
    if (route.service === WEB && route.feature) keys.push(ENDPOINT + ':' + route.feature);
    let source, retryAt = 0;
    for (const key of keys) {
      const item = gates.get(key);
      if (item?.retryAt > now) { source = item; retryAt = Math.max(retryAt, item.retryAt); }
    }
    return source ? {...source, retryAt, retryAfterMs:retryAt - now} : null;
  }
  const remaining = () => matching({service:WEB})?.retryAfterMs || 0;
  async function rateInfo(route = {service:WEB}) {
    if (!hydrate) hydrate = storage.get(COOLDOWN_KEY).then(restore).catch(err => { hydrate = null; throw err; });
    await hydrate;
    return matching(route);
  }
  function rateError(info) {
    return spotifyError('rate_limited', 'Spotify is limiting requests.', {status:429, ...info});
  }
  async function request(url, options = {}, beforeSend) {
    const route = routeFor(url, options.method);
    const blocked = await rateInfo(route);
    if (blocked) throw rateError(blocked);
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
      const reason = reasonIn(body, response);
      const specific = route.service === WEB && reason === 'QUOTA_EXCEEDED' && route.feature;
      const record = {
        limitScope:specific ? ENDPOINT : route.service,
        quotaScope:specific && route.feature === 'player' ? 'player' : 'other',
        quotaFeature:route.feature ?? 'unknown', reason,
        retryAt:now + retryDelay(response.headers.get('Retry-After'), now),
      };
      remember(record);
      // Serialize snapshots in observation order; a shorter, concurrent 429 may
      // not erase a prior deadline. In-memory protection survives a failed write.
      const snapshot = {version:2, gates:[...gates.values()].filter(g => g.retryAt > now)};
      saves = saves.then(() => storage.set(COOLDOWN_KEY, snapshot)).catch(() => {});
      await saves;
      // Report the direct response's reason, but the actual deadline for its route.
      const checkedAt = Date.now();
      const retryAt = matching(route, checkedAt)?.retryAt ?? record.retryAt;
      throw rateError({...record, retryAt, retryAfterMs:Math.max(0, retryAt - checkedAt)});
    }
    return response;
  }
  return { request, rateInfo, remaining };
}
