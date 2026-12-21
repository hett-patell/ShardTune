import * as storage from './storage.js';
import { createPKCEHandoff } from './spotify-pkce.js';
import { createSpotifyTransport, jsonOrNull, requireInterest, responseError, spotifyError } from './spotify-http.js';

const SCOPES = [
  'user-read-playback-state', 'user-modify-playback-state',
  'user-library-read', 'user-library-modify',
  'playlist-read-private', 'playlist-read-collaborative'
].join(' ');
const TOKEN_ENDPOINT = 'https://accounts.spotify.com/api/token';
const AUTH_ENDPOINT = 'https://accounts.spotify.com/authorize';
const API_BASE = 'https://api.spotify.com/v1';
// Playback and playlist reads default to tracks unless episodes are requested.
const ITEM_TYPES = 'track,episode';
const REDIRECT_URI = 'http://127.0.0.1:43827/spotify/callback';
const TOKEN_KEYS = ['access_token', 'refresh_token', 'expires_at'];
const GRANT_KEYS = [...TOKEN_KEYS, 'pkce_state', 'pkce_verifier'];
const http = createSpotifyTransport();

const authRequired = () => spotifyError('auth_required', 'Not authenticated. Connect Spotify.');
const invalid = message => spotifyError('invalid_request', message);
const badResponse = status => spotifyError('unavailable', 'Spotify returned an unreadable response.', { status });

let session = 0, refreshFlight = null;
function ensureSession(expected) { if (session !== expected) throw authRequired(); }

export async function setClientId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!id) throw invalid('Enter your Spotify Client ID.');
  if (id === await storage.get('client_id')) return false;
  session++; refreshFlight = null;
  const clearedHandoff = handoff.cancel();
  // The grant belongs to its public client. Replace the ID and invalidate the
  // previous credentials in one write rather than refreshing a different app.
  await storage.setAll({ client_id: id, access_token: null, refresh_token: null, expires_at: null });
  await Promise.all([clearedHandoff, storage.remove(['pkce_verifier', 'pkce_state'])]); // keys from older versions
  return true;
}
export async function hasClientId() { return !!(await storage.get('client_id')); }
export function getRedirectURL() { return REDIRECT_URI; }

const handoff = createPKCEHandoff({
  redirectUri: REDIRECT_URI, authorizeEndpoint: AUTH_ENDPOINT, scope: SCOPES,
  clientId: () => storage.get('client_id'), accountEpoch: () => session,
  async exchange(pending, code, check) {
    check();
    const response = await tokenRequest({ client_id: pending.clientId, grant_type: 'authorization_code',
      code, redirect_uri: REDIRECT_URI, code_verifier: pending.verifier }, check);
    const tokens = await jsonOrNull(response);
    check();
    if (!response.ok) throw responseError(response, tokens, true);
    const record = tokenRecord(tokens, null, response.status);
    session++; refreshFlight = null; // fence old-account read/refresh results
    await storage.setAll(record);
    return record.access_token;
  }
});
export const authenticate = () => handoff.start();
export const onAuthResult = listener => handoff.listen(listener);

function tokenRequest(fields, check) {
  return http.request(TOKEN_ENDPOINT, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields) }, check);
}
function tokenRecord(tokens, oldRefresh, status) {
  const refresh = tokens?.refresh_token || oldRefresh;
  const seconds = Number(tokens?.expires_in);
  if (typeof tokens?.access_token !== 'string' || !tokens.access_token || typeof refresh !== 'string' ||
      !refresh || !Number.isFinite(seconds) || seconds <= 0 || !Number.isSafeInteger(Date.now() + seconds * 1000)) {
    throw badResponse(status);
  }
  return { access_token: tokens.access_token, refresh_token: refresh, expires_at: Date.now() + seconds * 1000 };
}

export async function refreshAccessToken({ signal } = {}) {
  requireInterest(signal);
  let flight = refreshFlight;
  if (!flight) {
    flight = { interests: new Set(), required: false };
    refreshFlight = flight;
    flight.result = doRefresh(session, () => {
      if (!flight.required && ![...flight.interests].some(s => !s.aborted)) {
        throw spotifyError('cancelled', 'Playback read cancelled.');
      }
    }).finally(() => { if (refreshFlight === flight) refreshFlight = null; });
  }
  if (signal) flight.interests.add(signal);
  else flight.required = true;
  try { return await flight.result; }
  finally {
    flight.interests.delete(signal);
    requireInterest(signal);
  }
}
async function doRefresh(expected, stillNeeded) {
  const { client_id: clientId, refresh_token: refresh } = await storage.getAll(['client_id', 'refresh_token']);
  ensureSession(expected);
  if (!clientId || !refresh) throw authRequired();
  const response = await tokenRequest({ client_id: clientId, grant_type: 'refresh_token', refresh_token: refresh }, () => {
    ensureSession(expected); stillNeeded();
  });
  // Never cancel a refresh that has already been sent: the provider may have
  // rotated the grant, and other tabs or commands can share this same flight.
  const tokens = await jsonOrNull(response);
  ensureSession(expected);
  if (!response.ok) {
    // Only an explicit OAuth invalid_grant is evidence of a revoked credential.
    if ([400, 401].includes(response.status) && tokens?.error === 'invalid_grant') {
      await logout();
      throw authRequired();
    }
    throw responseError(response, tokens, true);
  }
  const record = tokenRecord(tokens, refresh, response.status);
  await storage.setAll(record); // accept rotation atomically; preserve the prior refresh token if omitted
  return record.access_token;
}
export async function getValidToken({ signal } = {}) {
  const expected = session;
  requireInterest(signal);
  const creds = await storage.getAll(TOKEN_KEYS);
  requireInterest(signal); ensureSession(expected);
  if (creds.access_token && Date.now() < (creds.expires_at || 0) - 60_000) return creds.access_token;
  if (!creds.refresh_token) return null;
  try { return await refreshAccessToken({ signal }); }
  catch (err) { if (err.code === 'auth_required') return null; throw err; }
}
export async function logout() {
  session++; refreshFlight = null;
  await Promise.all([storage.remove(GRANT_KEYS), handoff.cancel()]);
}

async function apiFetch(endpoint, options = {}, retrySignal = options.signal) {
  const expected = session;
  const signal = options.signal;
  const current = () => { requireInterest(signal); ensureSession(expected); };
  const token = await getValidToken({ signal });
  if (!token) throw authRequired();
  current();
  const read = !options.method || options.method === 'GET' || options.method === 'HEAD';
  const send = (bearer, check = current) => http.request(API_BASE + endpoint, {
    ...options, headers: { ...options.headers, Authorization: 'Bearer ' + bearer }
  }, check);
  let response = await send(token);
  current();
  if (response.status === 401) {
    // Spotify explicitly rejected this bearer. A missing reply, timeout or
    // server failure is not a rejection and must never replay a command.
    const stillWanted = () => { current(); requireInterest(retrySignal); };
    stillWanted();
    const latest = await storage.get('access_token');
    stillWanted();
    // Another request may already have renewed this same account's bearer.
    const renewed = latest && latest !== token ? latest : await refreshAccessToken({ signal: retrySignal });
    response = await send(renewed, stillWanted); // recheck immediately before dispatch, after the cooldown gate
    current();
    if (response.status === 401) throw spotifyError('auth_required', 'Spotify rejected the renewed session. Reconnect Spotify.', { status: 401 });
  }
  if (!response.ok) throw responseError(response, await jsonOrNull(response));
  if (response.status === 204 || !read) return null;
  const data = await jsonOrNull(response);
  current();
  if (data == null || typeof data !== 'object') throw badResponse(response.status);
  return data;
}

export const getRateLimitInfo = () => http.rateInfo();
export const getRateLimitRemaining = () => http.remaining();
export const isRateLimited = () => http.remaining() > 0;

export async function getPlayerState({ signal } = {}) {
  const state = await apiFetch('/me/player?' + new URLSearchParams({ additional_types: ITEM_TYPES }), { signal });
  if (state !== null && typeof state.is_playing !== 'boolean') throw badResponse(200);
  return state;
}
export const getDevices = ({ signal } = {}) => apiFetch('/me/player/devices', { signal });
export const getQueue = ({ signal } = {}) => apiFetch('/me/player/queue', { signal });

function jsonWrite(method, body) {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}
export async function play(deviceId, uris, contextUri, offset, retrySignal) {
  const params = deviceId ? '?' + new URLSearchParams({ device_id: deviceId }) : '';
  let body;
  if (contextUri) {
    body = { context_uri: contextUri };
    if (offset != null) body.offset = offset;
  } else if (uris != null) {
    // Start/Resume accepts standalone track URIs only; episodes may be
    // selected using an offset in a playlist context, above.
    if (!Array.isArray(uris) || !uris.length || uris.some(uri => typeof uri !== 'string' || !/^spotify:track:[A-Za-z0-9]+$/.test(uri))) {
      throw invalid('Select a Spotify track for standalone playback.');
    }
    body = { uris };
  }
  return apiFetch('/me/player/play' + params, body ? jsonWrite('PUT', body) : { method: 'PUT' }, retrySignal);
}
// An alarm's pause is revocable before dispatch as well as before a 401 retry.
export const pause = (retrySignal, { cancelWithIntent = false } = {}) =>
  apiFetch('/me/player/pause', { method: 'PUT', signal: cancelWithIntent ? retrySignal : undefined }, retrySignal);
export const next = retrySignal => apiFetch('/me/player/next', { method: 'POST' }, retrySignal);
export const previous = retrySignal => apiFetch('/me/player/previous', { method: 'POST' }, retrySignal);
export const seek = (positionMs, retrySignal) => apiFetch('/me/player/seek?' + new URLSearchParams({ position_ms: positionMs }), { method: 'PUT' }, retrySignal);
export const setVolume = (percent, retrySignal) => apiFetch('/me/player/volume?' + new URLSearchParams({ volume_percent: percent }), { method: 'PUT' }, retrySignal);
export const setShuffle = (state, retrySignal) => apiFetch('/me/player/shuffle?' + new URLSearchParams({ state }), { method: 'PUT' }, retrySignal);
export const setRepeat = (state, retrySignal) => apiFetch('/me/player/repeat?' + new URLSearchParams({ state }), { method: 'PUT' }, retrySignal);
export const transferPlayback = (deviceId, shouldPlay = true, retrySignal) =>
  apiFetch('/me/player', jsonWrite('PUT', { device_ids: [deviceId], play: shouldPlay }), retrySignal);
export function addToQueue(uri, deviceId, retrySignal) {
  const params = new URLSearchParams({ uri });
  if (deviceId) params.set('device_id', deviceId);
  return apiFetch('/me/player/queue?' + params, { method: 'POST' }, retrySignal);
}

function boundedLimit(value, max) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(1, Math.trunc(n))) : max;
}
export async function search(query, types = ['track', 'artist'], limit = 10, offset = 0, { signal } = {}) {
  const q = typeof query === 'string' ? query.trim() : '';
  if (!q || Array.from(q).length > 250) throw invalid('Enter a search between 1 and 250 characters.');
  if (!Array.isArray(types) || !types.length || types.some(t => !['track', 'artist'].includes(t))) {
    throw invalid('Search supports tracks and artists.');
  }
  limit = boundedLimit(limit, 10);
  if (!Number.isInteger(offset) || offset < 0 || offset + limit > 1000) throw invalid('Search results end at item 1,000.');
  return apiFetch('/search?' + new URLSearchParams({ q, type: [...new Set(types)].join(','), limit, offset }), { signal });
}

function trackParams(ids) {
  if (!Array.isArray(ids) || ids.length > 40 || ids.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id))) {
    throw invalid('Expected up to 40 track IDs.');
  }
  return new URLSearchParams({ uris: ids.map(id => 'spotify:track:' + id).join(',') });
}
export async function checkSavedTracks(ids, { signal } = {}) {
  const params = trackParams(ids);
  return ids.length ? apiFetch('/me/library/contains?' + params, { signal }) : [];
}
export async function saveTrack(id, retrySignal) { return apiFetch('/me/library?' + trackParams([id]), { method: 'PUT' }, retrySignal); }
export async function removeTrack(id, retrySignal) { return apiFetch('/me/library?' + trackParams([id]), { method: 'DELETE' }, retrySignal); }
export function getUserPlaylists(limit = 50, { signal } = {}) {
  return apiFetch('/me/playlists?limit=' + boundedLimit(limit, 50), { signal });
}
export function getPlaylistItems(id, limit = 100, { signal } = {}) {
  const params = new URLSearchParams({ limit: boundedLimit(limit, 100), additional_types: ITEM_TYPES });
  return apiFetch('/playlists/' + encodeURIComponent(id) + '/items?' + params, { signal });
}
