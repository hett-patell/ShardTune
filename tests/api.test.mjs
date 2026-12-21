import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { beforeEach, test } from 'node:test';

// Run the real extension API module; only the browser storage/events and HTTP
// boundary are simulated. No test has a path to Spotify or to real credentials.
let values, volatile, calls, responses, tabUrl;
let nextTab;
let serial = 0;
const expiry = () => Date.now() + 3_600_000;
function event() {
  const listeners = new Set();
  return { addListener(fn) { listeners.add(fn); }, removeListener(fn) { listeners.delete(fn); },
    emit(...args) { for (const fn of [...listeners]) fn(...args); } };
}
function area(data) {
  return {
    async get(keys) {
      const names = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(names.filter(k => k in data()).map(k => [k, structuredClone(data()[k])]));
    },
    async set(obj) { Object.assign(data(), structuredClone(obj)); },
    async remove(keys) { for (const key of [keys].flat()) delete data()[key]; }
  };
}
const local = area(() => values), session = area(() => volatile);
function restartWorkerEvents() {
  chrome.tabs.onRemoved = event();
  chrome.webNavigation.onBeforeNavigate = event();
  chrome.webNavigation.onCommitted = event();
  chrome.webNavigation.onErrorOccurred = event();
}
beforeEach(() => {
  values = { client_id: 'example-client', access_token: 'old-access', refresh_token: 'old-refresh', expires_at: expiry() };
  volatile = {}; calls = []; responses = []; tabUrl = null; nextTab = 7;
  globalThis.chrome = {
    storage: { local, session }, runtime: {},
    tabs: {
      onRemoved: event(),
      async create({ url }, cb) {
        if (url !== 'about:blank') tabUrl = new URL(url);
        const tab = { id: nextTab++ };
        cb?.(tab);
        return tab;
      },
      async update(id, props) { if (props.url) tabUrl = new URL(props.url); return { id }; },
      async remove() {}
    },
    webNavigation: { onBeforeNavigate: event(), onCommitted: event(), onErrorOccurred: event() }
  };
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: new URL(url), method: options.method || 'GET', options });
    assert.ok(responses.length, 'unexpected network attempt');
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return typeof next === 'function' ? next() : next;
  };
});
const fresh = () => import(new URL('../utils/spotify.js?case=' + ++serial, import.meta.url));
const reply = (status, value, headers) => new Response(value === undefined ? null : JSON.stringify(value), { status, headers });
const grant = (extra = {}) => reply(200, { access_token: 'new-access', expires_in: 3600, ...extra });
const tick = () => new Promise(resolve => setTimeout(resolve, 2));
async function waitFor(check) {
  const deadline = performance.now() + 4_000;
  while (!check() && performance.now() < deadline) await tick();
  assert.ok(check(), 'expected async operation to start');
}
function matches(code, status, reason) {
  return e => e.code === code && (status == null || e.status === status) && (reason == null || e.reason === reason);
}

for (const [label, response, code, status] of [
  ['temporary server rejection', () => reply(503, { error: 'temporarily_unavailable' }), 'unavailable', 503],
  ['offline refresh', () => new TypeError('network unavailable'), 'offline'],
  ['invalid client configuration', () => reply(400, { error: 'invalid_client' }), 'request_failed', 400],
  ['rate-limited token refresh', () => reply(429, { error: { reason: 'RATE_LIMITED' } }, { 'Retry-After': '15' }), 'rate_limited', 429],
  ['malformed successful refresh', () => reply(200, { expires_in: 3600 }), 'unavailable', 200],
]) {
  test(label + ' is not a sign-out and preserves the grant', async () => {
    const api = await fresh();
    values.expires_at = Date.now() - 1;
    responses.push(response());
    await assert.rejects(api.getValidToken(), matches(code, status));
    assert.equal(values.refresh_token, 'old-refresh');
    assert.equal(values.access_token, 'old-access');
    assert.equal(calls.length, 1);
  });
}

test('only a rejected OAuth grant signs out, without wiping the Client ID', async () => {
  const api = await fresh();
  values.expires_at = Date.now() - 1;
  responses.push(reply(400, { error: 'invalid_grant', error_description: 'grant is no longer valid' }));
  assert.equal(await api.getValidToken(), null);
  assert.equal(values.refresh_token ?? null, null);
  assert.equal(values.access_token ?? null, null);
  assert.equal(values.client_id, 'example-client');
  assert.equal(await api.getValidToken(), null);
  assert.equal(calls.length, 1);
});

for (const rotates of [false, true]) {
  test('concurrent refreshes share one call; rotation=' + rotates, async () => {
    const api = await fresh();
    values.expires_at = Date.now() - 1;
    responses.push(grant(rotates ? { refresh_token: 'rotated-refresh' } : {}));
    assert.deepEqual(await Promise.all([api.getValidToken(), api.getValidToken(), api.getValidToken()]), ['new-access', 'new-access', 'new-access']);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.href, 'https://accounts.spotify.com/api/token');
    assert.equal(calls[0].options.body.get('grant_type'), 'refresh_token');
    assert.equal(calls[0].options.body.get('refresh_token'), 'old-refresh');
    assert.equal(values.refresh_token, rotates ? 'rotated-refresh' : 'old-refresh');
    assert.equal(await api.getValidToken(), 'new-access');
  });
}

test('late refresh cannot restore credentials after explicit disconnect', async () => {
  const api = await fresh();
  let finish;
  responses.push(() => new Promise(resolve => { finish = resolve; }));
  const pending = api.refreshAccessToken();
  await waitFor(() => !!finish);
  await api.logout();
  finish(grant({ refresh_token: 'rotated-refresh' }));
  await assert.rejects(pending, matches('auth_required'));
  assert.equal(await api.getValidToken(), null);
  assert.equal(values.refresh_token ?? null, null);
});

test('changing client ID invalidates the old grant; saving the same ID preserves it', async () => {
  const api = await fresh();
  assert.equal(await api.setClientId('example-client'), false);
  assert.equal(await api.getValidToken(), 'old-access');
  assert.equal(await api.setClientId('another-example-client'), true);
  assert.equal(await api.getValidToken(), null);
  assert.equal(values.refresh_token ?? null, null);
  assert.equal(values.client_id, 'another-example-client');
  assert.equal(calls.length, 0);
});

test('only a confirmed no-content response means idle', async () => {
  const api = await fresh();
  responses.push(reply(204), new Response('invalid JSON', { status: 200 }), reply(200, null), reply(502));
  assert.equal(await api.getPlayerState(), null);
  for (const status of [200, 200, 502]) {
    await assert.rejects(api.getPlayerState(), matches('unavailable', status));
  }
});

for (const [status, reason, code] of [[403, 'PREMIUM_REQUIRED', 'forbidden'], [404, 'NO_ACTIVE_DEVICE', 'not_found']]) {
  test('keeps documented Spotify reason and HTTP ' + status, async () => {
    const api = await fresh();
    responses.push(reply(status, { error: { status, reason, message: 'Request denied' } }));
    await assert.rejects(api.pause(), matches(code, status, reason));
    assert.equal(calls.length, 1);
  });
}

test('one expired bearer on a read refreshes and retries the read only once', async () => {
  const api = await fresh();
  responses.push(reply(401), grant(), reply(200, { devices: [] }));
  assert.deepEqual(await api.getDevices(), { devices: [] });
  assert.deepEqual(calls.map(r => [r.method, r.url.pathname]), [
    ['GET', '/v1/me/player/devices'], ['POST', '/api/token'], ['GET', '/v1/me/player/devices']
  ]);
  assert.equal(calls[2].options.headers.Authorization, 'Bearer new-access');
  responses.push(reply(401), grant(), reply(401));
  await assert.rejects(api.getDevices(), matches('auth_required', 401));
  assert.equal(calls.length, 6);
});

test('a 401 on skip refreshes but never sends the control again', async () => {
  const api = await fresh();
  responses.push(reply(401), grant());
  await assert.rejects(api.next(), matches('command_not_replayed', 401));
  assert.deepEqual(calls.map(r => r.url.pathname), ['/v1/me/player/next', '/api/token']);
  responses.push(reply(204));
  await api.next();  // only an explicit second gesture may submit a new command
  assert.equal(calls.length, 3);
  assert.equal(calls[2].options.headers.Authorization, 'Bearer new-access');
});

for (const [label, failure, code] of [
  ['network failure', () => new TypeError('offline'), 'offline'],
  ['server failure', () => reply(503), 'unavailable']
]) {
  test(label + ' never replays a playback change', async () => {
    const api = await fresh();
    responses.push(failure());
    await assert.rejects(api.next(), matches(code));
    assert.equal(calls.length, 1);
  });
}

test('persists the longest Retry-After and the quota reason across worker restarts', async t => {
  let now = Date.UTC(2026, 0, 5, 10);
  t.mock.method(Date, 'now', () => now);
  const api = await fresh();
  responses.push(reply(429, { error: { status: 429, reason: 'QUOTA_EXCEEDED' } }, { 'Retry-After': '120' }));
  let first;
  await assert.rejects(api.next(), e => { first = e; return matches('rate_limited', 429, 'QUOTA_EXCEEDED')(e); });
  assert.equal(first.retryAfterMs, 120_000);
  assert.equal(first.retryAt, now + 120_000);
  now += 10_000;
  const restarted = await fresh();
  const info = await restarted.getRateLimitInfo();
  assert.equal(info.reason, 'QUOTA_EXCEEDED');
  assert.equal(info.quotaScope, 'other', 'skip is not a playback-state read');
  assert.equal(info.quotaFeature, 'other');
  assert.equal(info.retryAfterMs, 110_000);
  await assert.rejects(restarted.getQueue(), e => matches('rate_limited', 429, 'QUOTA_EXCEEDED')(e) && e.retryAt === first.retryAt);
  assert.equal(calls.length, 1);
  now += 110_000;
  responses.push(reply(200, { queue: [] }));
  assert.deepEqual(await restarted.getQueue(), { queue: [] });
  assert.equal(await restarted.getRateLimitInfo(), null);
});

for (const [name, header, delta] of [['HTTP date', 'Mon, 05 Jan 2026 10:00:42 GMT', 42_000], ['malformed', '12 garbage', 5_000], ['absent', undefined, 5_000]]) {
  test('Retry-After ' + name + ' uses a bounded definite cooldown', async t => {
    const now = Date.UTC(2026, 0, 5, 10);
    t.mock.method(Date, 'now', () => now);
    const api = await fresh();
    responses.push(reply(429, {}, header === undefined ? {} : { 'Retry-After': header }));
    await assert.rejects(api.getQueue(), e => e.code === 'rate_limited' && e.retryAt === now + delta);
    await assert.rejects(api.next(), matches('rate_limited', 429));
    assert.equal(calls.length, 1);
  });
}

test('search bounds and encodes real query, results per type, and page within Personal limit', async () => {
  const api = await fresh();
  responses.push(reply(200, {}), reply(200, {}));
  await api.search('  R&B + soul  ', ['track', 'artist'], 99, 990);
  await api.search('jazz', ['track'], 0);
  const q = calls[0].url.searchParams;
  assert.equal(q.get('q'), 'R&B + soul');
  assert.equal(q.get('type'), 'track,artist');
  assert.equal(q.get('limit'), '10');
  assert.equal(q.get('offset'), '990');
  assert.equal(calls[1].url.searchParams.get('limit'), '1');
  for (const args of [['x'.repeat(251)], ['  '], ['q', ['track'], 10, 991], ['q', ['unknown']]]) {
    await assert.rejects(api.search(...args), matches('invalid_request'));
  }
  assert.equal(calls.length, 2, 'invalid input should spend no quota');
});

for (const [name, path, read, body] of [
  ['playback', '/v1/me/player', api => api.getPlayerState(), {is_playing:true, item:{type:'episode'}}],
  ['playlist items', '/v1/playlists/mixed/items', api => api.getPlaylistItems('mixed', 20), {items:[{item:{type:'episode'}}]}]
]) {
  test(name + ' explicitly requests both tracks and episodes in the original read', async () => {
    const api = await fresh();
    responses.push(reply(200, body));
    assert.deepEqual(await read(api), body);
    assert.deepEqual(calls.map(c => [c.method, c.url.pathname, c.url.searchParams.get('additional_types')]),
      [['GET', path, 'track,episode']]);
  });
}

test('standalone playback accepts track URIs, not episodes; playlist episode offsets and resume still work', async () => {
  const api = await fresh();
  const track = 'spotify:track:4iV5W9uYEdYUVa79Axb7Rh';
  const episode = 'spotify:episode:5Xt5DXGzch68nYYamXrNxZ';
  const playlist = 'spotify:playlist:3cEYpjA9oz9GiPac4AsH4n';
  // A rejected selection must never turn into a start/resume command or spend quota.
  for (const uris of [[episode], [track, episode], []]) {
    await assert.rejects(api.play(undefined, uris), matches('invalid_request'));
  }
  assert.equal(calls.length, 0);
  responses.push(reply(204), reply(204), reply(204));
  await api.play(undefined, [track]);
  await api.play(undefined, undefined, playlist, {uri:episode});
  await api.play();
  assert.deepEqual(calls.map(c => c.options.body ? JSON.parse(c.options.body) : null),
    [{uris:[track]}, {context_uri:playlist, offset:{uri:episode}}, null]);
  assert.ok(calls.every(c => c.method === 'PUT' && c.url.pathname === '/v1/me/player/play'));
});

test('playlist items and track-only library reads use documented routes and bounds', async () => {
  const api = await fresh();
  responses.push(reply(200, { items: [] }), reply(200, [true]));
  await api.getPlaylistItems('demo-list', 999);
  assert.deepEqual(await api.checkSavedTracks(['demo-id']), [true]);
  assert.equal(calls[0].url.pathname, '/v1/playlists/demo-list/items');
  assert.equal(calls[0].url.searchParams.get('limit'), '100');
  assert.equal(calls[1].url.pathname, '/v1/me/library/contains');
  assert.equal(calls[1].url.searchParams.get('uris'), 'spotify:track:demo-id');
  assert.deepEqual(await api.checkSavedTracks([]), []);
  await assert.rejects(api.checkSavedTracks(Array.from({length: 41}, (_, i) => 'id'+i)), matches('invalid_request'));
  assert.equal(calls.length, 2);
});

test('loopback PKCE binds the exact callback/tab/state, sends S256 and no client secret', async () => {
  const api = await fresh();
  responses.push(grant({ refresh_token: 'new-grant' }));
  const login = api.authenticate();
  await waitFor(() => !!tabUrl);
  const expectedReturn = 'http://127.0.0.1:43827/spotify/callback';
  assert.equal(tabUrl.origin + tabUrl.pathname, 'https://accounts.spotify.com/authorize');
  assert.equal(tabUrl.searchParams.get('redirect_uri'), expectedReturn);
  assert.equal(tabUrl.searchParams.get('code_challenge_method'), 'S256');
  const scopes = tabUrl.searchParams.get('scope').split(' ');
  assert.ok(scopes.includes('user-modify-playback-state'));
  assert.deepEqual([...scopes].sort(), ['user-read-playback-state', 'user-modify-playback-state', 'user-library-modify', 'user-library-read', 'playlist-read-private', 'playlist-read-collaborative'].sort());
  const cb = expectedReturn + '?code=test-code&state=' + tabUrl.searchParams.get('state');
  for (const details of [{ tabId: 8, frameId: 0, url: cb }, { tabId: 7, frameId: 1, url: cb }, { tabId: 7, frameId: 0, url: cb.replace('callback?', 'callback-other?') }]) {
    chrome.webNavigation.onBeforeNavigate.emit(details);
  }
  assert.equal(calls.length, 0);
  chrome.webNavigation.onBeforeNavigate.emit({ tabId: 7, frameId: 0, url: cb });
  assert.equal(await login, 'new-access');
  const body = calls[0].options.body;
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('code'), 'test-code');
  assert.equal(body.get('redirect_uri'), expectedReturn);
  assert.equal(body.has('client_secret'), false);
  assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), tabUrl.searchParams.get('code_challenge'));
});

test('invalid state, absent authorization code, and tab cancellation never exchange a code', async () => {
  const api = await fresh();
  for (const reason of ['wrong-state', 'no-code', 'cancel']) {
    tabUrl = null;
    const tabId = nextTab;
    const login = api.authenticate();
    await waitFor(() => !!tabUrl);
    if (reason === 'cancel') chrome.tabs.onRemoved.emit(tabId);
    else {
      const params = new URLSearchParams({ state: reason === 'wrong-state' ? 'invalid' : tabUrl.searchParams.get('state') });
      if (reason === 'wrong-state') params.set('code', 'mock-code');
      chrome.webNavigation.onBeforeNavigate.emit({ tabId, frameId: 0, url: api.getRedirectURL() + '?' + params });
    }
    await assert.rejects(login);
    assert.equal(calls.length, 0);
    assert.equal(values.pkce_verifier ?? null, null);
  }
});

test('a restarted worker can finish consent from its original tab and consume the handoff exactly once', async () => {
  delete values.access_token; delete values.refresh_token;
  const before = await fresh();
  const abandoned = before.authenticate(); // former worker no longer exists to settle its JS promise
  abandoned.catch(() => {});
  await waitFor(() => !!tabUrl);
  assert.equal(values.pkce_verifier ?? null, null, 'do not persist an OAuth verifier in disk-backed local storage');
  const cb = before.getRedirectURL() + '?code=after-worker-restart&state=' + tabUrl.searchParams.get('state');
  restartWorkerEvents();
  const after = await fresh();
  let result;
  after.onAuthResult(r => { result = r; });
  responses.push(grant({ refresh_token: 'cold-grant' }));
  chrome.webNavigation.onBeforeNavigate.emit({ tabId: 7, frameId: 0, url: cb });
  chrome.webNavigation.onBeforeNavigate.emit({ tabId: 7, frameId: 0, url: cb }); // same callback, once
  await waitFor(() => !!result);
  assert.deepEqual(result, { ok: true });
  assert.equal(await after.getValidToken(), 'new-access');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.body.get('code'), 'after-worker-restart');
  assert.equal(Object.keys(volatile).length, 0, 'completed handoff removed from session storage');
});

test('disconnect invalidates an open handoff, including after worker suspension', async () => {
  const before = await fresh();
  const abandoned = before.authenticate();
  abandoned.catch(() => {});
  await waitFor(() => !!tabUrl);
  const cb = before.getRedirectURL() + '?code=after-disconnect&state=' + tabUrl.searchParams.get('state');
  restartWorkerEvents();
  const after = await fresh();
  await after.logout();
  chrome.webNavigation.onBeforeNavigate.emit({ tabId: 7, frameId: 0, url: cb });
  await tick();
  assert.equal(calls.length, 0);
  assert.equal(await after.getValidToken(), null);
  assert.equal(Object.keys(volatile).length, 0);
});

for (const lifecycle of ['onCommitted', 'onErrorOccurred']) {
  test('accepts the matching loopback callback on ' + lifecycle + ' without a second exchange', async () => {
    const api = await fresh();
    responses.push(grant({ refresh_token: 'ok' }));
    const login = api.authenticate();
    await waitFor(() => !!tabUrl);
    const event = { tabId: 7, frameId: 0, url: api.getRedirectURL() + '?code=redirect&state=' + tabUrl.searchParams.get('state') };
    chrome.webNavigation[lifecycle].emit(event);
    await waitFor(() => !!calls.length);
    assert.equal(await login, 'new-access');
    chrome.webNavigation.onBeforeNavigate.emit(event);
    await tick();
    assert.equal(calls.length, 1);
  });
}

test('attributes a player quota failure to its actual triggering endpoint across a restart', async () => {
  const api = await fresh();
  responses.push(reply(429, { error: { reason: 'QUOTA_EXCEEDED' } }, { 'Retry-After': '60' }));
  await assert.rejects(api.getPlayerState(), e => e.quotaScope === 'player' && e.quotaFeature === 'player' && e.reason === 'QUOTA_EXCEEDED');
  const cold = await fresh();
  await assert.rejects(cold.getQueue(), e => e.quotaScope === 'player' && e.quotaFeature === 'player' && e.reason === 'QUOTA_EXCEEDED');
  assert.equal(calls.length, 1);
});

test('preserves the longest overlapping deadline without losing a true player quota reason', async t => {
  const now = Date.UTC(2026, 0, 5, 10);
  t.mock.method(Date, 'now', () => now);
  const api = await fresh();
  let finishPlayer, finishQueue;
  responses.push(() => new Promise(resolve => { finishPlayer = resolve; }), () => new Promise(resolve => { finishQueue = resolve; }));
  const player = api.getPlayerState(), queue = api.getQueue();
  await waitFor(() => !!finishPlayer && !!finishQueue);
  finishPlayer(reply(429, { error: { reason: 'QUOTA_EXCEEDED' } }, { 'Retry-After': '15' }));
  await assert.rejects(player, matches('rate_limited'));
  finishQueue(reply(429, { error: { reason: 'RATE_LIMITED' } }, { 'Retry-After': '45' }));
  await assert.rejects(queue, e =>
    matches('rate_limited', 429, 'RATE_LIMITED')(e) && e.quotaScope === 'other' &&
    e.quotaFeature === 'queue' && e.retryAt === now + 45_000);
  const cold = await fresh();
  const info = await cold.getRateLimitInfo();
  assert.equal(info.retryAt, now + 45_000);
  assert.equal(info.reason, 'QUOTA_EXCEEDED');
  assert.equal(info.quotaScope, 'player');
  assert.equal(info.quotaFeature, 'player');
});

test('a command waiting for the local cooldown read is not issued after disconnect', async t => {
  const api = await fresh();
  const originalGet = local.get;
  let release;
  t.mock.method(local, 'get', function(keys) {
    if (keys === 'spotify_rate_limit') return new Promise(resolve => { release = () => resolve({}); });
    return originalGet.call(this, keys);
  });
  const pending = api.next();
  await waitFor(() => !!release);
  await api.logout();
  release();
  await assert.rejects(pending, matches('auth_required'));
  assert.equal(calls.length, 0);
});

test('malformed successful playback objects are unavailable, not an idle player', async () => {
  const api = await fresh();
  for (const malformed of [{}, [], { is_playing: 'false' }]) {
    responses.push(reply(200, malformed));
    await assert.rejects(api.getPlayerState(), matches('unavailable', 200));
  }
  responses.push(reply(200, { is_playing: false, item: null }));
  assert.deepEqual(await api.getPlayerState(), { is_playing: false, item: null });
});

test('closing the last interested popup during token refresh saves rotation but sends no player read', async () => {
  const api = await fresh(), view = new AbortController();
  values.expires_at = Date.now() - 1;
  let finish;
  responses.push(() => new Promise(resolve => { finish = resolve; }));
  const player = api.getPlayerState({ signal: view.signal });
  await waitFor(() => !!finish);
  view.abort();
  finish(grant({ refresh_token: 'rotated-in-flight' }));
  await assert.rejects(player, matches('cancelled'));
  assert.equal(values.refresh_token, 'rotated-in-flight');
  assert.deepEqual(calls.map(r => r.url.pathname), ['/api/token']);
});

test('a late 401 after view closure cannot start a refresh or replay its read', async () => {
  const api = await fresh(), view = new AbortController();
  let finish;
  responses.push(() => new Promise(resolve => { finish = resolve; }));
  const player = api.getPlayerState({ signal: view.signal });
  await waitFor(() => !!finish);
  view.abort();
  assert.equal(calls[0].options.signal.aborted, true, 'abort the already dispatched passive GET where possible');
  finish(reply(401)); // also exercise a response that won the abort race
  await assert.rejects(player, matches('cancelled'));
  assert.deepEqual(calls.map(r => r.url.pathname), ['/v1/me/player']);
});

for (const shared of [false, true]) {
  test('unsent token refresh honors remaining interest, including a deliberate caller=' + shared, async t => {
    const api = await fresh(), view = new AbortController();
    values.expires_at = Date.now() - 1;
    const get = local.get;
    let release;
    t.mock.method(local, 'get', function(keys) {
      if (Array.isArray(keys) && keys.includes('client_id') && keys.includes('refresh_token')) {
        return new Promise(resolve => { release = () => resolve({client_id:'example-client', refresh_token:'old-refresh'}); });
      }
      return get.call(this, keys);
    });
    const player = api.getPlayerState({ signal: view.signal });
    await waitFor(() => !!release);
    const deliberate = shared && api.getDevices();
    await tick();
    view.abort();
    if (shared) responses.push(grant(), reply(200, {devices:[]}));
    release();
    await assert.rejects(player, matches('cancelled'));
    if (shared) assert.deepEqual(await deliberate, {devices:[]});
    assert.deepEqual(calls.map(r => r.url.pathname), shared ? ['/api/token','/v1/me/player/devices'] : []);
  });
}

for (const [kind, read, path] of [
  ['queue', (api, signal) => api.getQueue({signal}), '/v1/me/player/queue'],
  ['saved status', (api, signal) => api.checkSavedTracks(['demo-id'], {signal}), '/v1/me/library/contains'],
  ['devices', (api, signal) => api.getDevices({signal}), '/v1/me/player/devices'],
  ['profile', (api, signal) => api.getUserProfile({signal}), '/v1/me'],
  ['playlists', (api, signal) => api.getUserPlaylists(20, {signal}), '/v1/me/playlists'],
  ['playlist items', (api, signal) => api.getPlaylistItems('demo-list', 20, {signal}), '/v1/playlists/demo-list/items'],
  ['search', (api, signal) => api.search('beach', undefined, undefined, 0, {signal}), '/v1/search']
]) {
  test(kind + ' read cancelled with its view cannot start a 401 follow-up', async () => {
    const api = await fresh(), view = new AbortController();
    let finish;
    responses.push(() => new Promise(resolve => { finish = resolve; }));
    const work = read(api, view.signal);
    await waitFor(() => !!finish);
    view.abort();
    finish(reply(401));
    await assert.rejects(work, matches('cancelled'));
    assert.equal(calls[0].options.signal.aborted, true);
    assert.deepEqual(calls.map(r => r.url.pathname), [path]);
  });
}


for (const [feature, direct, unrelated] of [
  ['queue', api => api.getQueue(), api => api.checkSavedTracks(['example-track'])],
  ['saved', api => api.checkSavedTracks(['example-track']), api => api.getQueue()],
  ['other', api => api.addToQueue('spotify:track:example-track'), api => api.getQueue()]
]) {
  test(feature + ' cooldown inherits attribution across unrelated reads and worker restart', async () => {
    const api = await fresh();
    responses.push(reply(429, { error: { reason: 'QUOTA_EXCEEDED' } }, { 'Retry-After': '60' }));
    const scoped = e => e.quotaScope === 'other' && e.quotaFeature === feature && matches('rate_limited', 429, 'QUOTA_EXCEEDED')(e);
    await assert.rejects(direct(api), scoped);
    await assert.rejects(unrelated(api), scoped);
    const restarted = await fresh();
    await assert.rejects(unrelated(restarted), scoped);
    assert.equal(calls.length, 1, 'obey the server cooldown without marking the waiting feature exhausted');
  });
}

test('overlapping feature quotas report each original response; the guard keeps original attribution', async t => {
  const now = Date.UTC(2026, 0, 5, 10);
  t.mock.method(Date, 'now', () => now);
  const api = await fresh();
  let finishQueue, finishSaved;
  responses.push(() => new Promise(resolve => { finishQueue = resolve; }), () => new Promise(resolve => { finishSaved = resolve; }));
  const queue = api.getQueue(), saved = api.checkSavedTracks(['example-track']);
  await waitFor(() => !!finishQueue && !!finishSaved);
  finishQueue(reply(429, { error: { reason: 'QUOTA_EXCEEDED' } }, { 'Retry-After': '90' }));
  await assert.rejects(queue, e => e.quotaFeature === 'queue' && e.retryAt === now + 90_000);
  finishSaved(reply(429, { error: { reason: 'QUOTA_EXCEEDED' } }, { 'Retry-After': '25' }));
  await assert.rejects(saved, e => e.quotaFeature === 'saved' && e.retryAt === now + 90_000);
  const restarted = await fresh();
  await assert.rejects(restarted.getPlayerState(),
    e => e.reason === 'QUOTA_EXCEEDED' && e.quotaFeature === 'queue' && e.retryAt === now + 90_000);
  assert.equal(calls.length, 2);
});
