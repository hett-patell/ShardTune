import * as storage from './storage.js';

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
  'spotifyCooldowns', 'displayName'
];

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

export async function authenticate() {
  const clientId = await getClientId();
  const redirectUrl = getRedirectURL();

  const codeVerifier = generateRandom(64);
  const codeChallenge = await sha256(codeVerifier);
  const state = generateRandom(16);

  await storage.set('pkce_verifier', codeVerifier);
  await storage.set('pkce_state', state);

  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUrl,
    scope: SCOPES,
    state,
    code_challenge_method: 'S256',
    code_challenge: codeChallenge
  });

  const authUrl = `${AUTH_ENDPOINT}?${params}`;

  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      let tabId = null;
      let timeoutId = null;

      function cleanup() {
        clearTimeout(timeoutId);
        chrome.webNavigation.onBeforeNavigate.removeListener(onBeforeNavigate);
        chrome.tabs.onRemoved.removeListener(onRemoved);
      }

      function fail(error) {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      }

      function succeed(value) {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      }

      function onBeforeNavigate(details) {
        if (tabId == null || details.tabId !== tabId || details.frameId !== 0) return;
        // Exact origin + path match (query carries the code) — prefix matching
        // would also accept e.g. /spotify/callback.evil.
        let u, r;
        try { u = new URL(details.url); r = new URL(redirectUrl); } catch { return; }
        if (u.origin !== r.origin || u.pathname !== r.pathname) return;

        cleanup();
        chrome.tabs.remove(tabId).catch(() => {});

        handleRedirect(details.url, state, codeVerifier, clientId, redirectUrl)
          .then(succeed, fail);
      }

      function onRemoved(removedTabId) {
        if (removedTabId !== tabId) return;
        fail(new Error('Auth cancelled — tab was closed'));
      }

      chrome.tabs.create({ url: authUrl }, tab => {
        if (settled) {
          if (tab?.id != null) chrome.tabs.remove(tab.id).catch(() => {});
          return;
        }
        if (chrome.runtime.lastError || tab?.id == null) {
          fail(new Error(chrome.runtime.lastError?.message || 'Could not open Spotify authorization'));
          return;
        }
        tabId = tab.id;
        chrome.webNavigation.onBeforeNavigate.addListener(onBeforeNavigate);
        chrome.tabs.onRemoved.addListener(onRemoved);
        timeoutId = setTimeout(() => {
          cleanup();
          if (tabId != null) chrome.tabs.remove(tabId).catch(() => {});
          fail(new Error('Spotify authorization timed out'));
        }, 10 * 60 * 1000);
      });
    });
  } catch (error) {
    await storage.remove(['pkce_verifier', 'pkce_state']);
    throw error;
  }
}

async function handleRedirect(responseUrl, expectedState, codeVerifier, clientId, redirectUrl) {
  const url = new URL(responseUrl);
  const error = url.searchParams.get('error');
  if (error) {
    throw new Error(`Spotify denied: ${error}`);
  }

  const code = url.searchParams.get('code');
  const returnedState = url.searchParams.get('state');

  if (returnedState !== expectedState) {
    throw new Error('State mismatch');
  }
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
    const body = await tokenResponse.text();
    throw new Error(`Token exchange failed: ${tokenResponse.status} — ${body}`);
  }

  const tokens = await tokenResponse.json();
  await saveTokens(tokens);

  await storage.remove('pkce_verifier');
  await storage.remove('pkce_state');

  return tokens.access_token;
}

async function saveTokens(tokens) {
  await storage.setAll({
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    expires_at: Date.now() + tokens.expires_in * 1000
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
let loadingCooldowns;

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
  const limits = cooldowns ?? await (loadingCooldowns ??= storage.get(COOLDOWNS_KEY).then(value => (cooldowns = value || {})));
  const route = limits[key];
  const shared = limits[sharedKey];
  const limit = (shared?.until ?? 0) > (route?.until ?? 0) ? shared : route;
  if (limit?.until > Date.now()) throw limitError(limit);
}

async function recordCooldown(response, key, quota) {
  const header = response.headers.get('Retry-After');
  const seconds = header?.trim() ? Number(header) : NaN;
  const wait = Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : quota ? 60 : 5;
  const now = Date.now();
  const until = Math.max(now + wait * 1000, cooldowns[key]?.until ?? 0);
  for (const [expiredKey, limit] of Object.entries(cooldowns)) {
    if (limit.until <= now) delete cooldowns[expiredKey];
  }
  const limit = { until, quota };
  cooldowns[key] = limit;
  // The service worker can be evicted before the Retry-After window expires.
  await storage.set(COOLDOWNS_KEY, cooldowns);
  return limitError(limit);
}

let refreshPromise = null;

async function refreshAccessToken() {
  if (refreshPromise) return refreshPromise;
  refreshPromise = doRefresh();
  try { return await refreshPromise; }
  finally { refreshPromise = null; }
}

function reauthorize() {
  return new SpotifyError('Spotify authorization expired or was revoked. Connect Spotify again.', {
    status: 401, code: 'AUTH_REQUIRED'
  });
}

async function doRefresh() {
  const clientId = await getClientId();
  const refreshToken = await storage.get('refresh_token');
  if (!refreshToken) throw reauthorize();

  await checkCooldown('token');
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
    throw new SpotifyError('Could not reach Spotify to refresh the connection. Try again shortly.');
  }

  if (!response.ok) {
    const body = await response.json().catch(() => null);
    if (body?.error === 'invalid_grant') {
      await logout();
      throw reauthorize();
    }
    if (body?.error === 'invalid_client') {
      throw new SpotifyError('Spotify rejected this Client ID. Check the app in your Spotify Developer Dashboard.', {
        status: response.status, code: 'INVALID_CLIENT'
      });
    }
    if (response.status === 429) throw await recordCooldown(response, 'token', false);
    throw new SpotifyError('Spotify could not refresh the connection. Try again shortly.', { status: response.status });
  }

  const tokens = await response.json();
  await saveTokens({
    ...tokens,
    refresh_token: tokens.refresh_token || refreshToken
  });
  return tokens.access_token;
}

async function getValidToken() {
  const { expires_at: expiresAt, access_token: accessToken, refresh_token: refreshToken } = await storage.getAll(['expires_at', 'access_token', 'refresh_token']);
  if (!accessToken && !refreshToken) {
    throw new SpotifyError('Connect Spotify to continue.', { code: 'AUTH_REQUIRED' });
  }
  return !accessToken || Date.now() > (expiresAt || 0) - 60000
    ? refreshAccessToken()
    : accessToken;
}

export async function logout() {
  cooldowns = undefined;
  loadingCooldowns = undefined;
  await storage.remove(AUTH_STORAGE_KEYS);
}

async function apiFetch(endpoint, options = {}) {
  // Bucket membership is not published. A quota error blocks the affected
  // operation across item IDs and pages, without disabling unrelated features.
  const path = endpoint.split('?', 1)[0].replace(/^\/playlists\/[^/]+\/items$/, '/playlists/{id}/items');
  const key = `${options.method ?? 'GET'} ${path}`;
  await checkCooldown(key, 'api');

  const request = token => fetch(`${API_BASE}${endpoint}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...options.headers
    }
  });

  const token = await getValidToken();
  let response = await request(token);

  if (response.status === 401) {
    // Another request may already have renewed the rejected token.
    const currentToken = await storage.get('access_token');
    if (!currentToken) throw reauthorize();
    const newToken = currentToken === token ? await refreshAccessToken() : currentToken;
    response = await request(newToken);
    if (response.status === 401) {
      if (await storage.get('access_token') === newToken) await logout();
      throw reauthorize();
    }
  }

  if (!response.ok) {
    const body = await response.json().catch(() => null);
    if (response.status === 429) {
      const quota = body?.error?.reason === 'QUOTA_EXCEEDED';
      throw await recordCooldown(response, quota ? key : 'api', quota);
    }
    const detail = body?.error?.message;
    throw new SpotifyError(`Spotify API error: ${response.status}${detail ? ` — ${detail}` : ''}`, { status: response.status });
  }

  // Several write endpoints return an empty 200 or 204.
  return response.json().catch(() => null);
}

export function getPlayerState() {
  return apiFetch('/me/player');
}

export function getDevices() {
  return apiFetch('/me/player/devices');
}

export function getQueue() {
  return apiFetch('/me/player/queue');
}

export function play(deviceId, uris, contextUri, offset) {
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
  });
}

export function pause() {
  return apiFetch('/me/player/pause', { method: 'PUT' });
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

export function setShuffle(state) {
  return apiFetch(`/me/player/shuffle?state=${state}`, { method: 'PUT' });
}

export function setRepeat(mode) {
  return apiFetch(`/me/player/repeat?state=${mode}`, { method: 'PUT' });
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

export async function checkSavedTracks(ids) {
  const uris = ids.slice(0, 40).map(id => `spotify:track:${id}`).join(',');
  return apiFetch(`/me/library/contains?uris=${encodeURIComponent(uris)}`);
}

export async function saveTrack(id) {
  const uris = encodeURIComponent(`spotify:track:${id}`);
  return apiFetch(`/me/library?uris=${uris}`, { method: 'PUT' });
}

export async function removeTrack(id) {
  const uris = encodeURIComponent(`spotify:track:${id}`);
  return apiFetch(`/me/library?uris=${uris}`, { method: 'DELETE' });
}

const TRACK_BATCH_LIMIT = 100;

function getTrackBatch(ids) {
  return apiFetch(`/tracks?ids=${encodeURIComponent(ids.join(','))}`);
}

export async function getTracks(ids) {
  if (!ids.length) return { tracks: [] };
  if (ids.length <= TRACK_BATCH_LIMIT) return getTrackBatch(ids);

  const tracks = [];
  for (let offset = 0; offset < ids.length; offset += TRACK_BATCH_LIMIT) {
    const page = await getTrackBatch(ids.slice(offset, offset + TRACK_BATCH_LIMIT));
    tracks.push(...page.tracks);
  }
  return { tracks };
}

export async function getUserPlaylists(limit = 50) {
  return apiFetch(`/me/playlists?limit=${limit}`);
}

export async function getPlaylistItems(playlistId, limit = 100) {
  return apiFetch(`/playlists/${encodeURIComponent(playlistId)}/items?limit=${encodeURIComponent(limit)}`);
}

// Queue

export async function addToQueue(uri, deviceId) {
  const params = new URLSearchParams({ uri });
  if (deviceId) params.set('device_id', deviceId);
  return apiFetch(`/me/player/queue?${params}`, { method: 'POST' });
}

// Search

export async function search(query, types = ['track', 'artist'], limit = 10) {
  const params = new URLSearchParams({
    q: query,
    type: types.join(','),
    limit: String(limit),
    best_match: 'true'
  });
  return apiFetch(`/search?${params}`);
}

// Library

export async function getLikedSongs(limit = 50, offset = 0) {
  return apiFetch(`/me/tracks?limit=${limit}&offset=${offset}`);
}
