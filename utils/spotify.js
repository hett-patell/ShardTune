import { artistReleasePage, artistReleasesPath } from './artist-releases.js';
import * as storage from './storage.js';
import { playlistItemsPath } from './playlist-link.js';

const SCOPES = [
  'user-read-playback-state',     // player state, devices, queue
  'user-modify-playback-state',   // transport controls
  'user-read-currently-playing',  // now-playing + queue
  'user-read-recently-played',    // history / energy curve
  'user-top-read',                // top artists & tracks
  'user-library-read',            // /me/library/contains
  'user-library-modify',          // /me/library save/remove
  'user-follow-read',             // unified library contains
  'user-follow-modify',           // unified library save/remove
  'playlist-read-private',        // read user's private playlists
  'playlist-read-collaborative'   // read collaborative playlists
].join(' ');
const TOKEN_ENDPOINT = 'https://accounts.spotify.com/api/token';
const AUTH_ENDPOINT = 'https://accounts.spotify.com/authorize';
const API_BASE = 'https://api.spotify.com/v1';
const AUTH_STORAGE_KEYS = [
  'access_token', 'refresh_token', 'expires_at',
  'pkce_verifier', 'pkce_state',
  'shardtune_web_token', 'shardtune_web_token_ts',
  'spotifyCooldowns', 'displayName', 'spotifySessionId'
];
const SESSION_STORAGE_KEY = 'spotifySessionId';
const PENDING_AUTH_KEY = 'pendingAuthFlow';
const AUTH_FLOW_TTL_MS = 10 * 60 * 1000;

let authQueue = Promise.resolve();
let sessionBoundary = 0;
function withAuthLock(task) {
  const result = authQueue.then(task, task);
  authQueue = result.catch(() => {});
  return result;
}

function generateRandom(length) {
  const array = new Uint8Array(length);
  crypto.getRandomValues(array);
  return Array.from(array, b => b.toString(16).padStart(2, '0')).join('');
}

async function sha256(plain) {
  const encoder = new TextEncoder();
  const data = encoder.encode(plain);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function getClientId() {
  const id = await storage.get('client_id');
  if (!id) throw new Error('Client ID not configured');
  return id;
}

export async function setClientId(id) {
  await storage.set('client_id', id);
}

export async function hasClientId() {
  const id = await storage.get('client_id');
  return !!id;
}

const REDIRECT_URI = 'http://127.0.0.1:43827/spotify/callback';

export function getRedirectURL() {
  return REDIRECT_URI;
}

async function removePendingAuth(expectedState, canRemove = () => true) {
  return withAuthLock(async () => {
    const flow = await storage.get(PENDING_AUTH_KEY);
    if (!flow || (expectedState && flow.state !== expectedState) || !canRemove()) return null;
    await storage.remove(PENDING_AUTH_KEY);
    return flow;
  });
}

export function startAuthentication() {
  return withAuthLock(async () => {
    const clientId = await getClientId();
    const codeVerifier = generateRandom(64);
    const state = generateRandom(16);
    const params = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: REDIRECT_URI,
      scope: SCOPES,
      state,
      code_challenge_method: 'S256',
      code_challenge: await sha256(codeVerifier)
    });
    const previous = await storage.get(PENDING_AUTH_KEY);
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    const flow = { state, codeVerifier, clientId, expiresAt: Date.now() + AUTH_FLOW_TTL_MS, tabId: tab.id };
    try {
      await storage.set(PENDING_AUTH_KEY, flow);
      if (previous) chrome.tabs.remove(previous.tabId).catch(() => {});
      await chrome.tabs.update(tab.id, { url: `${AUTH_ENDPOINT}?${params}`, active: true });
      return flow;
    } catch (error) {
      await storage.remove(PENDING_AUTH_KEY);
      chrome.tabs.remove(tab.id).catch(() => {});
      throw error;
    }
  });
}

const exchangingTabs = new Set();

export async function handleAuthNavigation({ url, tabId, frameId }) {
  if (frameId !== 0 || url.split(/[?#]/, 1)[0] !== REDIRECT_URI || exchangingTabs.has(tabId)) {
    return { handled: false };
  }

  // Mark the callback synchronously before storage yields to a tab-close event.
  exchangingTabs.add(tabId);
  try {
    const flow = await storage.get(PENDING_AUTH_KEY);
    if (!flow || flow.tabId !== tabId) return { handled: false };
    try {
      if (flow.expiresAt <= Date.now()) throw new Error('Spotify authorization timed out');
      const tokens = await handleRedirect(url, flow.state, flow.codeVerifier, flow.clientId, REDIRECT_URI);
      const sessionId = await saveNewSessionTokens(tokens, flow.state);
      return { handled: true, sessionId };
    } catch (error) {
      if (!(await removePendingAuth(flow.state))) return { handled: false };
      return { handled: true, error };
    } finally {
      chrome.tabs.remove(tabId).catch(() => {});
    }
  } finally {
    exchangingTabs.delete(tabId);
  }
}

export async function handleAuthTabRemoved(tabId) {
  const flow = await storage.get(PENDING_AUTH_KEY);
  if (!flow || flow.tabId !== tabId) return null;
  if (!(await removePendingAuth(flow.state, () => !exchangingTabs.has(tabId)))) return null;
  return new Error('Auth cancelled — tab was closed');
}

export async function expirePendingAuth() {
  const flow = await storage.get(PENDING_AUTH_KEY);
  if (!flow || flow.expiresAt > Date.now()) return null;
  if (!(await removePendingAuth(flow.state))) return null;
  if (flow.tabId != null) chrome.tabs.remove(flow.tabId).catch(() => {});
  return new Error('Spotify authorization timed out');
}

export async function cancelPendingAuth() {
  const flow = await removePendingAuth();
  if (flow?.tabId != null) chrome.tabs.remove(flow.tabId).catch(() => {});
}

async function handleRedirect(responseUrl, expectedState, codeVerifier, clientId, redirectUrl) {
  const url = new URL(responseUrl);
  if (url.searchParams.get('state') !== expectedState) throw new Error('State mismatch');
  const error = url.searchParams.get('error');
  if (error) {
    throw new Error(`Spotify denied: ${error}`);
  }

  const code = url.searchParams.get('code');
  if (!code) {
    throw new Error('Missing authorization code');
  }

  const tokenResponse = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUrl,
      code_verifier: codeVerifier
    })
  });

  if (!tokenResponse.ok) {
    const body = await tokenResponse.json().catch(() => null);
    const error = body?.error;
    throw new Error(error === 'invalid_client'
      ? 'Spotify rejected this Client ID. Choose Change Client ID and check your Developer Dashboard.'
      : `Spotify token exchange failed (${tokenResponse.status}).`);
  }

  return tokenResponse.json();
}

function saveNewSessionTokens(tokens, state) {
  return withAuthLock(async () => {
    const flow = await storage.get(PENDING_AUTH_KEY);
    if (flow?.state !== state) throw staleSession();
    if (flow.expiresAt <= Date.now()) throw new Error('Spotify authorization timed out');
    sessionBoundary++;
    const sessionId = generateRandom(16);
    await storage.setAll({
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_at: Date.now() + tokens.expires_in * 1000,
      [SESSION_STORAGE_KEY]: sessionId
    });
    await storage.remove([PENDING_AUTH_KEY, 'pkce_verifier', 'pkce_state', 'displayName',
      'shardtune_web_token', 'shardtune_web_token_ts']);
    return sessionId;
  });
}

async function readSessionId() {
  return storage.get(SESSION_STORAGE_KEY);
}

export async function getSessionId() {
  const existing = await readSessionId();
  if (existing) return existing;
  return withAuthLock(async () => {
    const current = await readSessionId();
    if (current) return current;
    const { access_token: access, refresh_token: refresh } = await storage.getAll(['access_token', 'refresh_token']);
    if (!access && !refresh) return null;
    const id = generateRandom(16);
    await storage.set(SESSION_STORAGE_KEY, id);
    return id;
  });
}

export async function isSessionCurrent(sessionId) {
  return typeof sessionId === 'string' && sessionId.length > 0 && (await readSessionId()) === sessionId;
}

async function clearSessionIfCurrent(sessionId) {
  return withAuthLock(async () => {
    if ((await readSessionId()) !== sessionId) return false;
    sessionBoundary++;
    await storage.remove(AUTH_STORAGE_KEYS);
    cooldowns = undefined;
    return true;
  });
}

class SpotifyError extends Error {
  constructor(message, { status, code, retryAt } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAt = retryAt;
  }
}

const COOLDOWNS_KEY = 'spotifyCooldowns';
let cooldowns;

async function ensureCooldowns() {
  if (!cooldowns) cooldowns = (await storage.get(COOLDOWNS_KEY)) || {};
  return cooldowns;
}

export async function hasPlaybackQuotaCooldown() {
  const limit = (await ensureCooldowns())['GET /me/player'];
  return Boolean(limit?.quota && limit.until > Date.now());
}

function staleSession() {
  return new SpotifyError('Spotify session changed.', { code: 'STALE_SESSION' });
}

function limitError({ until, quota }) {
  const seconds = Math.max(0, Math.ceil((until - Date.now()) / 1000));
  const wait = seconds >= 60 ? `${Math.ceil(seconds / 60)} min` : `${seconds} s`;
  const message = quota ? 'Spotify quota exceeded.' : 'Spotify rate limit reached.';
  return new SpotifyError(`${message} Try again in ${wait}.`, {
    status: 429,
    code: quota ? 'QUOTA_EXCEEDED' : 'RATE_LIMITED',
    retryAt: until
  });
}

async function checkCooldown(key, sharedKey) {
  const limits = await ensureCooldowns();
  const route = limits[key];
  const shared = limits[sharedKey];
  const limit = (shared?.until ?? 0) > (route?.until ?? 0) ? shared : route;
  if (limit?.until > Date.now()) throw limitError(limit);
}

function recordCooldown(response, key, quota, sessionId) {
  return withAuthLock(async () => {
    if (!(await isSessionCurrent(sessionId))) throw staleSession();
    return saveCooldown(response, key, quota);
  });
}

async function saveCooldown(response, key, quota) {
  const limits = await ensureCooldowns();
  const header = response.headers.get('Retry-After');
  const seconds = header?.trim() ? Number(header) : NaN;
  const wait = Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : quota ? 60 : 5;
  const now = Date.now();
  const until = Math.max(now + wait * 1000, limits[key]?.until ?? 0);
  for (const [expiredKey, limit] of Object.entries(limits)) {
    if (limit.until <= now) delete limits[expiredKey];
  }
  const limit = { until, quota };
  limits[key] = limit;
  // The service worker can be evicted before the Retry-After window expires.
  await storage.set(COOLDOWNS_KEY, limits);
  return limitError(limit);
}

let refreshPromise = null; // { sessionId, promise }

async function refreshAccessToken(sessionId) {
  const currentSession = sessionId || await getSessionId();
  if (!currentSession) throw reauthorize();
  if (refreshPromise?.sessionId === currentSession) return refreshPromise.promise;
  const promise = doRefresh(currentSession);
  const entry = { sessionId: currentSession, promise };
  refreshPromise = entry;
  try { return await promise; }
  finally { if (refreshPromise === entry) refreshPromise = null; }
}

function reauthorize() {
  return new SpotifyError('Spotify authorization expired or was revoked. Connect Spotify again.', {
    status: 401, code: 'AUTH_REQUIRED'
  });
}

async function doRefresh(sessionId) {
  if (!(await isSessionCurrent(sessionId))) throw staleSession();
  const clientId = await getClientId();
  const refreshToken = await storage.get('refresh_token');
  if (!(await isSessionCurrent(sessionId))) throw staleSession();
  if (!refreshToken) throw reauthorize();

  await checkCooldown('token');
  if (!(await isSessionCurrent(sessionId))) throw staleSession();
  let response;
  try {
    response = await fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        grant_type: 'refresh_token',
        refresh_token: refreshToken
      })
    });
  } catch {
    if (!(await isSessionCurrent(sessionId))) throw staleSession();
    throw new SpotifyError('Could not reach Spotify to refresh the connection. Try again shortly.', { code: 'NETWORK_ERROR' });
  }
  if (!(await isSessionCurrent(sessionId))) throw staleSession();

  if (!response.ok) {
    const body = await response.json().catch(() => null);
    if (!(await isSessionCurrent(sessionId))) throw staleSession();
    if (body?.error === 'invalid_grant') {
      const cleared = await clearSessionIfCurrent(sessionId);
      if (!cleared) throw staleSession();
      throw reauthorize();
    }
    if (body?.error === 'invalid_client') {
      throw new SpotifyError('Spotify rejected this Client ID. Check the app in your Spotify Developer Dashboard.', {
        status: response.status, code: 'INVALID_CLIENT'
      });
    }
    if (response.status === 429) throw await recordCooldown(response, 'token', false, sessionId);
    throw new SpotifyError('Spotify could not refresh the connection. Try again shortly.', { status: response.status });
  }

  const tokens = await response.json();
  await saveRefreshedTokens(tokens, sessionId, refreshToken);
  return tokens.access_token;
}

async function saveRefreshedTokens(tokens, sessionId, refreshToken) {
  return withAuthLock(async () => {
    const currentSession = await readSessionId();
    const currentRefresh = await storage.get('refresh_token');
    if (currentSession !== sessionId || currentRefresh !== refreshToken) throw staleSession();
    await storage.setAll({
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token || refreshToken,
      expires_at: Date.now() + tokens.expires_in * 1000,
      [SESSION_STORAGE_KEY]: sessionId
    });
  });
}

async function acquireToken(sessionId) {
  if (!sessionId) throw reauthorize();
  const { expires_at: expiresAt, access_token: accessToken, refresh_token: refreshToken } =
    await storage.getAll(['expires_at', 'access_token', 'refresh_token']);
  if (!(await isSessionCurrent(sessionId))) throw staleSession();
  if (!accessToken && !refreshToken) throw reauthorize();
  const token = !accessToken || Date.now() > (expiresAt || 0) - 60000
    ? await refreshAccessToken(sessionId)
    : accessToken;
  if (!(await isSessionCurrent(sessionId))) throw staleSession();
  return { token, sessionId };
}

export function logout(expectedSession) {
  return withAuthLock(async () => {
    const current = await readSessionId();
    if (expectedSession !== undefined && current !== null && current !== expectedSession) return false;
    sessionBoundary++;
    await storage.remove(AUTH_STORAGE_KEYS);
    cooldowns = undefined;
    return true;
  });
}

async function apiFetch(endpoint, options = {}, expectedSession) {
  const boundary = sessionBoundary;
  const sessionId = expectedSession === undefined ? await getSessionId() : expectedSession;
  if (boundary !== sessionBoundary) throw staleSession();
  if (!sessionId) throw reauthorize();
  // Bucket membership is not published. A quota error blocks the affected
  // operation across item IDs and pages, without disabling unrelated features.
  const path = endpoint.split('?', 1)[0].replace(/^\/playlists\/[^/]+\/items$/, '/playlists/{id}/items')
    .replace(/^\/artists\/[^/]+\/albums$/, '/artists/{id}/albums');
  const key = `${options.method ?? 'GET'} ${path}`;
  await checkCooldown(key, 'api');

  const request = token => fetch(`${API_BASE}${endpoint}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...options.headers
    }
  });

  const { token } = await acquireToken(sessionId);
  if (boundary !== sessionBoundary) throw staleSession();
  let response = await request(token);
  if (!(await isSessionCurrent(sessionId))) throw staleSession();

  if (response.status === 401) {
    // Another request may already have renewed the rejected token.
    const currentToken = await storage.get('access_token');
    if (!(await isSessionCurrent(sessionId))) throw staleSession();
    if (!currentToken) {
      await clearSessionIfCurrent(sessionId);
      throw reauthorize();
    }
    const newToken = currentToken === token ? await refreshAccessToken(sessionId) : currentToken;
    if (!(await isSessionCurrent(sessionId))) throw staleSession();
    response = await request(newToken);
    if (!(await isSessionCurrent(sessionId))) throw staleSession();
    if (response.status === 401) {
      const cleared = await clearSessionIfCurrent(sessionId);
      if (!cleared) throw staleSession();
      throw reauthorize();
    }
  }

  if (!response.ok) {
    const body = await response.json().catch(() => null);
    if (!(await isSessionCurrent(sessionId))) throw staleSession();
    if (response.status === 429) {
      const quota = body?.error?.reason === 'QUOTA_EXCEEDED';
      throw await recordCooldown(response, quota ? key : 'api', quota, sessionId);
    }
    const detail = body?.error?.message;
    throw new SpotifyError(`Spotify API error: ${response.status}${detail ? ` — ${detail}` : ''}`, { status: response.status });
  }

  // Several write endpoints return an empty 200 or 204.
  const data = await response.json().catch(() => null);
  if (!(await isSessionCurrent(sessionId))) throw staleSession();
  return data;
}

export function getPlayerState(sessionId) {
  return apiFetch('/me/player', undefined, sessionId);
}

export function getDevices(sessionId) {
  return apiFetch('/me/player/devices', undefined, sessionId);
}

export function getQueue() {
  return apiFetch('/me/player/queue');
}

export function play(deviceId, uris, contextUri, offset, sessionId) {
  const params = deviceId ? `?device_id=${encodeURIComponent(deviceId)}` : '';
  let body;
  if (contextUri) {
    body = { context_uri: contextUri };
    if (offset != null) body.offset = offset;
  } else if (uris?.length) {
    body = { uris };
  }
  return apiFetch(`/me/player/play${params}`, {
    method: 'PUT',
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
  }, sessionId);
}

export function pause(sessionId) {
  return apiFetch('/me/player/pause', { method: 'PUT' }, sessionId);
}

export function next() {
  return apiFetch('/me/player/next', { method: 'POST' });
}

export function previous() {
  return apiFetch('/me/player/previous', { method: 'POST' });
}

export function seek(positionMs) {
  return apiFetch(`/me/player/seek?position_ms=${positionMs}`, { method: 'PUT' });
}

export function setVolume(percent) {
  return apiFetch(`/me/player/volume?volume_percent=${percent}`, { method: 'PUT' });
}

export function setShuffle(state, sessionId) {
  return apiFetch(`/me/player/shuffle?state=${state}`, { method: 'PUT' }, sessionId);
}

export function setRepeat(mode, sessionId) {
  return apiFetch(`/me/player/repeat?state=${mode}`, { method: 'PUT' }, sessionId);
}

export function transferPlayback(deviceId, shouldPlay = true) {
  return apiFetch('/me/player', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_ids: [deviceId], play: shouldPlay })
  });
}

export function getUserProfile() {
  return apiFetch('/me');
}

export function getRecentlyPlayed(limit = 50) {
  return apiFetch(`/me/player/recently-played?limit=${limit}`);
}

export function getTopArtists(timeRange = 'short_term', limit = 10) {
  return apiFetch(`/me/top/artists?time_range=${timeRange}&limit=${limit}`);
}

export function getTopTracks(timeRange = 'short_term', limit = 10) {
  return apiFetch(`/me/top/tracks?time_range=${timeRange}&limit=${limit}`);
}

// NB: /audio-features is deprecated by Spotify (403 for apps created after
// 2024-11-27) and intentionally not used — energy comes from a local proxy.

export async function checkSavedTracks(ids, sessionId) {
  const uris = ids.slice(0, 40).map(id => `spotify:track:${id}`).join(',');
  return apiFetch(`/me/library/contains?uris=${encodeURIComponent(uris)}`, undefined, sessionId);
}

export async function saveTrack(id) {
  const uris = encodeURIComponent(`spotify:track:${id}`);
  return apiFetch(`/me/library?uris=${uris}`, { method: 'PUT' });
}

export async function removeTrack(id) {
  const uris = encodeURIComponent(`spotify:track:${id}`);
  return apiFetch(`/me/library?uris=${uris}`, { method: 'DELETE' });
}

export async function getArtistReleases(artistId, offset = 0, sessionId) {
  const path = artistReleasesPath(artistId, offset);
  const page = await apiFetch(path, undefined, sessionId);
  return artistReleasePage(page, artistId, offset);
}

const TRACK_BATCH_LIMIT = 100;

function getTrackBatch(ids, sessionId) {
  return apiFetch(`/tracks?ids=${encodeURIComponent(ids.join(','))}`, undefined, sessionId);
}

export async function getTracks(ids, sessionId) {
  if (!ids.length) return { tracks: [] };
  sessionId ??= await getSessionId();
  if (ids.length <= TRACK_BATCH_LIMIT) return getTrackBatch(ids, sessionId);

  const tracks = [];
  for (let offset = 0; offset < ids.length; offset += TRACK_BATCH_LIMIT) {
    const page = await getTrackBatch(ids.slice(offset, offset + TRACK_BATCH_LIMIT), sessionId);
    tracks.push(...page.tracks);
  }
  return { tracks };
}

export async function getUserPlaylists(limit = 50) {
  return apiFetch(`/me/playlists?limit=${limit}`);
}

export async function getPlaylistItems(playlistId, limit = 100, offset = 0, sessionId) {
  return apiFetch(playlistItemsPath(playlistId, limit, offset), undefined, sessionId);
}

// Queue

export async function addToQueue(uri, deviceId) {
  const params = new URLSearchParams({ uri });
  if (deviceId) params.set('device_id', deviceId);
  return apiFetch(`/me/player/queue?${params}`, { method: 'POST' });
}

// Search

export async function search(query, types = ['track', 'artist'], limit = 10, sessionId) {
  const params = new URLSearchParams({
    q: query,
    type: types.join(','),
    limit: String(limit),
    best_match: 'true'
  });
  return apiFetch(`/search?${params}`, undefined, sessionId);
}

// Library

export async function getLikedSongs(limit = 50, offset = 0) {
  return apiFetch(`/me/tracks?limit=${limit}&offset=${offset}`);
}
