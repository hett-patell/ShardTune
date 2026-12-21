import { afterEach, beforeEach, expect, test } from 'bun:test';

const realFetch = globalThis.fetch;
const realNow = Date.now;
const initialTime = 1_800_000_000_000;
let now;
let stored;
let instance = 0;
let createdTabs;
let removedTabs;

const local = {
  async get(keys) {
    return Object.fromEntries([keys].flat().filter(key => key in stored).map(key => [key, structuredClone(stored[key])]));
  },
  async set(values) { Object.assign(stored, structuredClone(values)); },
  async remove(keys) { for (const key of [keys].flat()) delete stored[key]; }
};

beforeEach(() => {
  now = initialTime;
  Date.now = () => now;
  stored = { client_id: 'fixture-app', access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_at: now + 3_600_000 };
  createdTabs = [];
  removedTabs = [];
  globalThis.chrome = {
    storage: { local },
    runtime: { lastError: undefined },
    tabs: {
      create: async () => ({ id: 77 }),
      async update(id, { url }) {
        createdTabs.push(url);
      },
      remove(tabId) {
        removedTabs.push(tabId);
        return Promise.resolve();
      }
    }
  };
  globalThis.fetch = () => { throw new Error('Unexpected fetch'); };
});

afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
  delete globalThis.chrome;
});

const client = () => import(`../utils/spotify.js?instance=${++instance}`);
const waitResponse = (seconds, reason) => Response.json({ error: { status: 429, reason } }, {
  status: 429, headers: { 'Retry-After': String(seconds) }
});

function trackIds(url) {
  const { pathname, searchParams } = new URL(url);
  expect(pathname).toBe('/v1/tracks');
  return searchParams.get('ids').split(',');
}

test('catalog batches honor the 100-ID limit and preserve order, duplicates, and null slots', async () => {
  const spotify = await client();
  const calls = [];
  globalThis.fetch = async url => {
    const ids = trackIds(url);
    calls.push(ids);
    return Response.json({ tracks: ids.map(id => id === 'missing' ? null : { id }) });
  };
  const ids = ['missing', ...Array.from({ length: 98 }, (_, i) => `track${i}`), 'repeat', 'repeat', 'missing'];
  expect((await spotify.getTracks([])).tracks).toEqual([]);
  const { tracks } = await spotify.getTracks(ids);
  expect(calls.map(batch => batch.length)).toEqual([100, 2]);
  expect(tracks.map(track => track?.id ?? null)).toEqual(ids.map(id => id === 'missing' ? null : id));
});

test('search opts into Best Match alongside normal results', async () => {
  const spotify = await client();
  const track = { type: 'track', uri: 'spotify:track:fixture' };
  const artist = { type: 'artist', uri: 'spotify:artist:fixture' };
  globalThis.fetch = async url => {
    const { pathname, searchParams } = new URL(url);
    expect(pathname).toBe('/v1/search');
    expect(Object.fromEntries(searchParams)).toEqual({ q: 'album & artist', type: 'track,artist', limit: '8', best_match: 'true' });
    return Response.json({ best_match: { items: [artist] }, tracks: { items: [track] }, artists: { items: [artist] } });
  };
  const result = await spotify.search('album & artist', ['track', 'artist'], 8);
  expect(result.best_match.items[0]).toEqual(artist);
  expect(result.tracks.items).toEqual([track]);
});

test('podcast results use one show-and-episode catalog GET with Best Match, without enrichment', async () => {
  const spotify = await client();
  const { podcastResultsHTML } = await import('../popup/podcast-search.js');
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push([new URL(url), options.method || 'GET']);
    return Response.json({ shows: { items: [{ type: 'show', id: 'fixture', name: 'Field Notes' }] },
      episodes: { items: [{ type: 'episode', id: 'episode', name: 'The Pilot' }] } });
  };
  const html = podcastResultsHTML(await spotify.search('Deep & quiet', ['show', 'episode'], 8));
  expect(calls.length).toBe(1);
  const [[url, method]] = calls;
  expect(method).toBe('GET');
  expect(url.origin + url.pathname).toBe('https://api.spotify.com/v1/search');
  expect(Object.fromEntries(url.searchParams)).toEqual({ q: 'Deep & quiet', type: 'show,episode', limit: '8', best_match: 'true' });
  expect(html).toContain('Field Notes');
  expect(html).toContain('The Pilot');
});

test('quota blocks the operation across playlist IDs and worker restarts, not unrelated reads', async () => {
  const spotify = await client();
  const requests = [];
  const followed = '3cEYpjA9oz9GiPac4AsH4n', other = '37i9dQZF1DXcBWIGoYBM5M';
  globalThis.fetch = async url => {
    const { pathname } = new URL(url);
    requests.push(pathname);
    return pathname.includes('/' + followed + '/') ? waitResponse(1800, 'QUOTA_EXCEEDED') : Response.json({ items: [] });
  };
  await expect(spotify.getPlaylistItems(followed)).rejects.toMatchObject({ status: 429, code: 'QUOTA_EXCEEDED', retryAt: now + 1_800_000 });
  const restarted = await client();
  await expect(restarted.getPlaylistItems(other)).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
  expect(await restarted.getUserPlaylists()).toEqual({ items: [] });
  now += 1_800_000;
  expect(await restarted.getPlaylistItems(other)).toEqual({ items: [] });
  expect(requests).toEqual(['/v1/playlists/' + followed + '/items', '/v1/me/playlists', '/v1/playlists/' + other + '/items']);
});

test('burst rate limit blocks other API calls until Retry-After, without replaying the failed write', async () => {
  const spotify = await client();
  const requests = [];
  globalThis.fetch = async (url, { method }) => {
    requests.push([new URL(url).pathname, method]);
    return requests.length === 1 ? waitResponse(11) : new Response(null, { status: 204 });
  };
  await expect(spotify.pause()).rejects.toMatchObject({ status: 429, code: 'RATE_LIMITED', retryAt: now + 11_000 });
  await expect(spotify.getPlayerState()).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  now += 11_000;
  expect(await spotify.getPlayerState()).toBeNull();
  expect(requests).toEqual([['/v1/me/player/pause', 'PUT'], ['/v1/me/player', undefined]]);
});

for (const [label, respond, error] of [
  ['network failure', () => { throw new TypeError('offline'); }, /reach Spotify/],
  ['server error', () => new Response(null, { status: 503 }), /could not refresh/],
  ['invalid client', () => Response.json({ error: 'invalid_client' }, { status: 400 }), /Client ID/]
]) {
  test(`refresh ${label} preserves the current grant`, async () => {
    const spotify = await client();
    stored.expires_at = now - 1;
    globalThis.fetch = async url => {
      expect(new URL(url).pathname).toBe('/api/token');
      return respond();
    };
    await expect(spotify.getQueue()).rejects.toThrow(error);
    expect(stored).toMatchObject({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_at: now - 1 });
  });
}

test('token 429 backs off refresh, preserves the grant and recovers when eligible', async () => {
  const spotify = await client();
  stored.expires_at = now - 1;
  let refreshes = 0;
  globalThis.fetch = async (url, { headers }) => {
    if (new URL(url).pathname === '/api/token') {
      return ++refreshes === 1 ? waitResponse(30) : Response.json({ access_token: 'renewed', expires_in: 3600 });
    }
    expect(headers.Authorization).toBe('Bearer renewed');
    return Response.json({ queue: [] });
  };
  await expect(spotify.getQueue()).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAt: now + 30_000 });
  await expect(spotify.getDevices()).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  expect(refreshes).toBe(1);
  expect(stored.refresh_token).toBe('fixture-refresh');
  now += 30_000;
  expect(await spotify.getQueue()).toEqual({ queue: [] });
  expect(refreshes).toBe(2);
  expect(stored.refresh_token).toBe('fixture-refresh');
});

test('expired or revoked refresh grant requires reconnect and clears all account state', async () => {
  const spotify = await client();
  stored.expires_at = now - 1;
  Object.assign(stored, {
    pkce_verifier: 'verifier',
    pkce_state: 'state',
    shardtune_web_token: 'web-token',
    shardtune_web_token_ts: now,
    displayName: 'Old User',
    spotifyCooldowns: { api: { until: now - 1, quota: false } }
  });
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return Response.json({ error: 'invalid_grant' }, { status: 400 });
  };
  await expect(spotify.getPlayerState()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  await expect(spotify.getPlayerState()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  expect(requests).toBe(1);
  expect(stored).toEqual({ client_id: 'fixture-app' });
});

test('refresh token renews a session with no access token', async () => {
  const spotify = await client();
  delete stored.access_token;
  globalThis.fetch = async (url, { body }) => {
    if (new URL(url).pathname === '/api/token') {
      expect(body.get('grant_type')).toBe('refresh_token');
      return Response.json({ access_token: 'renewed', expires_in: 3600 });
    }
    expect(url).toBe('https://api.spotify.com/v1/me/player/queue');
    return Response.json({ queue: [] });
  };
  expect(await spotify.getQueue()).toEqual({ queue: [] });
  expect(stored.access_token).toBe('renewed');
});

test('listening time does not accrue across a null playback state', async () => {
  const analytics = await import('../utils/analytics.js');
  await analytics.resetSession();
  const track = {
    id: 'track-fixture',
    name: 'Track',
    artists: [{ name: 'Artist' }],
    album: { name: 'Album', images: [] },
    duration_ms: 200000
  };
  await analytics.processPlayerState({ is_playing: true, item: track });
  now += 5000;
  await analytics.processPlayerState({ is_playing: true, item: track });
  expect(analytics.getSession().totalListenMs).toBe(5000);
  await analytics.processPlayerState({ is_playing: false, item: null });
  now += 300000;
  await analytics.processPlayerState({ is_playing: true, item: track });
  expect(analytics.getSession().totalListenMs).toBe(5000);
  await analytics.resetSession();
});

test('clear analytics waits for queued track writes and leaves empty counters', async () => {
  const analytics = await import('../utils/analytics.js');
  await analytics.resetSession();
  const pendingWrite = analytics.updateTrackAnalytics(70);
  await analytics.clearAnalytics();
  await pendingWrite;
  expect(analytics.getSession().totalListenMs).toBe(0);
  expect(await analytics.getPeakHours()).toEqual(new Array(24).fill(0));
  expect(stored.peakHours).toBeUndefined();
  expect(stored.musicMemory).toBeUndefined();
  expect(stored.streak).toBeUndefined();
});

test('concurrent calls with an expired access token renew it once and use the rotated token', async () => {
  const spotify = await client();
  stored.expires_at = now - 1;
  let renewals = 0;
  globalThis.fetch = async (url, { body, headers }) => {
    if (new URL(url).pathname === '/api/token') {
      renewals++;
      expect(body.get('refresh_token')).toBe('fixture-refresh');
      return Response.json({ access_token: 'renewed', refresh_token: 'rotated', expires_in: 3600 });
    }
    expect(headers.Authorization).toBe('Bearer renewed');
    return new Response(null, { status: 204 });
  };
  await expect(Promise.all([spotify.getDevices(), spotify.getQueue()])).resolves.toEqual([null, null]);
  expect(renewals).toBe(1);
  expect(stored.refresh_token).toBe('rotated');
});

test('a second unauthorized response after one refresh sends the user to reconnect', async () => {
  const spotify = await client();
  const requests = [];
  globalThis.fetch = async (url, { headers }) => {
    if (new URL(url).pathname === '/api/token') {
      requests.push('refresh');
      return Response.json({ access_token: 'renewed', expires_in: 3600 });
    }
    requests.push(headers.Authorization);
    return Response.json({ error: { status: 401, message: 'Unauthorized' } }, { status: 401 });
  };
  await expect(spotify.getQueue()).rejects.toMatchObject({ status: 401, code: 'AUTH_REQUIRED' });
  expect(requests).toEqual(['Bearer fixture-access', 'refresh', 'Bearer renewed']);
  expect(stored).toEqual({ client_id: 'fixture-app' });
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('logout during an in-flight refresh discards the late token write', async () => {
  const spotify = await client();
  stored.expires_at = now - 1;
  const started = deferred();
  const response = deferred();
  globalThis.fetch = () => {
    started.resolve();
    return response.promise;
  };

  const request = spotify.getQueue();
  await started.promise;
  await spotify.logout();
  response.resolve(Response.json({ access_token: 'late-access', refresh_token: 'late-refresh', expires_in: 3600 }));

  await expect(request).rejects.toMatchObject({ code: 'STALE_SESSION' });
  expect(stored).toEqual({ client_id: 'fixture-app' });
});

test('an in-flight refresh cannot clear a newly connected account on invalid_grant', async () => {
  const spotify = await client();
  stored.expires_at = now - 1;
  const started = deferred();
  const response = deferred();
  globalThis.fetch = () => {
    started.resolve();
    return response.promise;
  };

  const request = spotify.getQueue();
  await started.promise;
  Object.assign(stored, {
    spotifySessionId: 'new-session',
    access_token: 'new-access',
    refresh_token: 'new-refresh',
    expires_at: now + 3_600_000
  });
  response.resolve(Response.json({ error: 'invalid_grant' }, { status: 400 }));

  await expect(request).rejects.toMatchObject({ code: 'STALE_SESSION' });
  expect(stored).toMatchObject({
    spotifySessionId: 'new-session',
    access_token: 'new-access',
    refresh_token: 'new-refresh'
  });
});

test('a stale 401 response is not retried with a newly connected account token', async () => {
  const spotify = await client();
  const oldSession = await spotify.getSessionId();
  const started = deferred();
  const response = deferred();
  let calls = 0;
  globalThis.fetch = () => {
    calls++;
    started.resolve();
    return response.promise;
  };

  const request = spotify.getQueue();
  await started.promise;
  Object.assign(stored, {
    spotifySessionId: 'new-session',
    access_token: 'new-access',
    refresh_token: 'new-refresh',
    expires_at: now + 3_600_000
  });
  response.resolve(Response.json({ error: { status: 401, message: 'Unauthorized' } }, { status: 401 }));

  await expect(request).rejects.toMatchObject({ code: 'STALE_SESSION' });
  expect(calls).toBe(1);
  expect(oldSession).toBeString();
  expect(stored.spotifySessionId).toBe('new-session');
  expect(stored.access_token).toBe('new-access');
});

test('OAuth pending flow survives a worker restart and completes the callback', async () => {
  const first = await client();
  const flow = await first.startAuthentication();
  expect(createdTabs[0]).toContain('https://accounts.spotify.com/authorize?');
  expect(createdTabs[0]).toContain(`state=${flow.state}`);
  expect(stored.pendingAuthFlow).toMatchObject({ tabId: 77, state: flow.state });

  const restarted = await client();
  let exchanges = 0;
  globalThis.fetch = async url => {
    exchanges++;
    expect(url).toBe('https://accounts.spotify.com/api/token');
    return Response.json({ access_token: 'oauth-access', refresh_token: 'oauth-refresh', expires_in: 3600 });
  };
  const redirect = `http://127.0.0.1:43827/spotify/callback?code=fixture-code&state=${flow.state}`;
  const result = await restarted.handleAuthNavigation({ frameId: 0, tabId: 77, url: redirect });

  expect(result).toEqual({ handled: true, sessionId: stored.spotifySessionId });
  expect(exchanges).toBe(1);
  expect(stored.pendingAuthFlow).toBeUndefined();
  expect(stored.access_token).toBe('oauth-access');
  expect(stored.refresh_token).toBe('oauth-refresh');
  expect(stored.spotifySessionId).toBeString();
  expect(removedTabs).toContain(77);

  const duplicate = await restarted.handleAuthNavigation({ frameId: 0, tabId: 77, url: redirect });
  expect(duplicate).toEqual({ handled: false });
  expect(exchanges).toBe(1);
});

test('closing or expiring the OAuth tab clears the pending flow', async () => {
  const first = await client();
  await first.startAuthentication();
  const closed = await first.handleAuthTabRemoved(77);
  expect(closed.message).toContain('tab was closed');
  expect(stored.pendingAuthFlow).toBeUndefined();

  const second = await client();
  await second.startAuthentication();
  now += 10 * 60 * 1000 + 1;
  const expired = await second.expirePendingAuth();
  expect(expired.message).toContain('timed out');
  expect(stored.pendingAuthFlow).toBeUndefined();
  expect(removedTabs).toContain(77);
});

test('OAuth navigation for another tab is ignored', async () => {
  const spotify = await client();
  const flow = await spotify.startAuthentication();
  const redirect = `http://127.0.0.1:43827/spotify/callback?code=fixture-code&state=${flow.state}`;
  const result = await spotify.handleAuthNavigation({ frameId: 0, tabId: 999, url: redirect });
  expect(result).toEqual({ handled: false });
  expect(stored.pendingAuthFlow).toMatchObject({ state: flow.state, tabId: 77 });
});

test('closing the consent tab after the callback begins does not cancel the approved login', async () => {
  const spotify = await client();
  const flow = await spotify.startAuthentication();
  const started = deferred();
  const response = deferred();
  globalThis.fetch = () => { started.resolve(); return response.promise; };
  const url = `${spotify.getRedirectURL()}?code=fixture-code&state=${flow.state}`;
  const callback = spotify.handleAuthNavigation({ frameId: 0, tabId: flow.tabId, url });
  await started.promise;
  expect(await spotify.handleAuthTabRemoved(flow.tabId)).toBeNull();
  response.resolve(Response.json({ access_token: 'approved', refresh_token: 'approved-refresh', expires_in: 3600 }));
  expect(await callback).toMatchObject({ handled: true, sessionId: expect.any(String) });
  expect(stored.access_token).toBe('approved');
});

test('disconnecting during the OAuth exchange does not install its credentials', async () => {
  const spotify = await client();
  const flow = await spotify.startAuthentication();
  const started = deferred();
  const response = deferred();
  globalThis.fetch = () => { started.resolve(); return response.promise; };
  const url = `${spotify.getRedirectURL()}?code=fixture-code&state=${flow.state}`;
  const callback = spotify.handleAuthNavigation({ frameId: 0, tabId: flow.tabId, url });
  await started.promise;
  await spotify.cancelPendingAuth();
  await spotify.logout();
  response.resolve(Response.json({ access_token: 'late', refresh_token: 'late', expires_in: 3600 }));
  expect(await callback).toEqual({ handled: false });
  expect(stored).toEqual({ client_id: 'fixture-app' });
});

async function worker() {
  const event = () => {
    let listen;
    return { addListener(fn) { listen = fn; }, emit(...args) { return listen(...args); } };
  };
  const alarms = new Map();
  Object.assign(chrome.runtime, { onConnect: event(), onStartup: event(), onInstalled: event() });
  chrome.tabs.onRemoved = event();
  chrome.webNavigation = { onBeforeNavigate: event() };
  chrome.commands = { onCommand: event() };
  chrome.alarms = {
    onAlarm: event(),
    async create(name, info) { alarms.set(name, info); },
    async clear(name) { return alarms.delete(name); }
  };
  await import(`../background.js?worker=${++instance}`);
  return {
    alarms,
    fire: (name, scheduledTime = now) => chrome.alarms.onAlarm.emit({ name, scheduledTime }),
    connect() {
      const messages = [];
      const onMessage = event();
      const onDisconnect = event();
      const listeners = new Map();
      chrome.runtime.onConnect.emit({ onMessage, onDisconnect, postMessage(message) {
        messages.push(message);
        listeners.get(message.type)?.(message);
      } });
      return {
        messages,
        send: message => onMessage.emit(message),
        wait(type) {
          return messages.find(message => message.type === type) ??
            new Promise(resolve => listeners.set(type, resolve));
        },
        disconnect: () => onDisconnect.emit()
      };
    }
  };
}

test('a successful playback response arriving after worker logout cannot reopen the player', async () => {
  const started = deferred();
  const response = deferred();
  globalThis.fetch = () => { started.resolve(); return response.promise; };
  const bg = await worker();
  const polling = bg.fire('shardtune-poll');
  await started.promise;
  const port = bg.connect();
  try {
    await port.send({ action: 'logout' });
    expect(port.messages.some(message => message.type === 'auth-required')).toBe(true);
    response.resolve(Response.json({ is_playing: true, item: { id: 'old-track' } }));
    await polling;
    expect(port.messages.filter(message => ['auth-success', 'state'].includes(message.type))).toEqual([]);
  } finally {
    port.disconnect();
  }
});

test('a stale sleep alarm neither pauses early nor removes a replacement while pausing', async () => {
  const started = deferred();
  const pause = deferred();
  let pauses = 0;
  globalThis.fetch = async url => {
    if (new URL(url).pathname === '/v1/me/player/pause') {
      pauses++;
      started.resolve();
      return pause.promise;
    }
    return new Response(null, { status: 204 });
  };
  stored.sleepTimer = now + 60_000;
  const bg = await worker();
  await bg.fire('shardtune-sleep');
  expect(pauses).toBe(0);
  now += 60_000;
  const firing = bg.fire('shardtune-sleep');
  await started.promise;
  const port = bg.connect();
  try {
    await port.send({ action: 'set-sleep', minutes: 15 });
    const replacement = now + 15 * 60_000;
    pause.resolve(new Response(null, { status: 204 }));
    await firing;
    expect(stored.sleepTimer).toBe(replacement);
    expect(bg.alarms.get('shardtune-sleep')?.when).toBe(replacement);
    expect(port.messages.some(message => message.type === 'sleep-fired')).toBe(false);
  } finally {
    port.disconnect();
    await port.send({ action: 'logout' });
  }
});

test('quota pause survives a worker restart and an expired cooldown until an explicit retry', async () => {
  let playerReads = 0;
  globalThis.fetch = async url => {
    if (new URL(url).pathname !== '/v1/me/player') return Response.json({ devices: [] });
    return ++playerReads === 1 ? waitResponse(30, 'QUOTA_EXCEEDED') : new Response(null, { status: 204 });
  };
  const first = await worker();
  await first.fire('shardtune-poll');
  expect(first.alarms.has('shardtune-rate-limit')).toBe(false);
  expect(first.alarms.has('shardtune-poll')).toBe(false);

  now += 60_000;
  const restarted = await worker();
  await restarted.fire('shardtune-poll');
  await restarted.fire('shardtune-rate-limit');
  expect(playerReads).toBe(1);
  const port = restarted.connect();
  try {
    expect(await port.wait('auth-success')).toMatchObject({ pollingPaused: true });
    await port.wait('quota-paused');
    expect(playerReads).toBe(1);
    await port.send({ action: 'resume-polling' });
    await restarted.fire('shardtune-poll');
    expect(playerReads).toBeGreaterThan(1);
  } finally {
    port.disconnect();
    await port.send({ action: 'logout' });
  }
});

test('a signed-out dashboard receives a definitive state without Spotify traffic', async () => {
  delete stored.access_token;
  delete stored.refresh_token;
  let requests = 0;
  globalThis.fetch = () => { requests++; throw new Error('Unexpected request'); };
  const bg = await worker();
  const port = bg.connect();
  try {
    await port.wait('auth-required');
    await bg.fire('shardtune-poll');
    expect(requests).toBe(0);
  } finally {
    port.disconnect();
  }
});

test('disconnect removes previous listening aggregates and legacy web credentials', async () => {
  Object.assign(stored, {
    peakHours: Array(24).fill(5), musicMemory: [{ plays: 7 }], streak: { count: 3 },
    shardtune_web_token: 'legacy-fixture', shardtune_web_token_ts: now
  });
  globalThis.fetch = async () => new Response(null, { status: 204 });
  const bg = await worker();
  const port = bg.connect();
  try {
    await port.send({ action: 'logout' });
    await port.wait('auth-required');
    for (const key of ['peakHours', 'musicMemory', 'streak', 'shardtune_web_token', 'shardtune_web_token_ts']) {
      expect(stored[key]).toBeUndefined();
    }
  } finally {
    port.disconnect();
  }
});

test('playback 403 stops polling across worker restart and permits a manual retry', async () => {
  let playerReads = 0;
  globalThis.fetch = async url => {
    if (new URL(url).pathname !== '/v1/me/player') return Response.json({ devices: [] });
    return ++playerReads === 1 ? Response.json({ error: { status: 403 } }, { status: 403 }) : new Response(null, { status: 204 });
  };
  const first = await worker();
  await first.fire('shardtune-poll');
  await first.fire('shardtune-poll');
  expect(playerReads).toBe(1);
  expect(first.alarms.has('shardtune-poll')).toBe(false);
  const restarted = await worker();
  const port = restarted.connect();
  try {
    expect(await port.wait('auth-success')).toMatchObject({ pollingPaused: true });
    expect((await port.wait('playback-blocked')).data).toContain('denied playback access');
    expect(playerReads).toBe(1);
    await port.send({ action: 'resume-polling' });
    await port.wait('state');
    expect(playerReads).toBe(2);
  } finally {
    port.disconnect();
    await port.send({ action: 'logout' });
  }
});

test('quota exhaustion in search and device fallback does not interrupt playback polling', async () => {
  let playerReads = 0;
  globalThis.fetch = async url => {
    if (new URL(url).pathname === '/v1/me/player') {
      playerReads++;
      return new Response(null, { status: 204 });
    }
    return waitResponse(500, 'QUOTA_EXCEEDED');
  };
  const bg = await worker();
  const port = bg.connect();
  try {
    await port.wait('state');
    await port.send({ action: 'search', query: 'fixture', seq: 1 });
    expect((await port.wait('search-results')).error).toContain('quota exceeded');
    const reads = playerReads;
    await bg.fire('shardtune-poll');
    expect(playerReads).toBeGreaterThan(reads);
    expect(port.messages.some(message => message.type === 'quota-paused')).toBe(false);
  } finally {
    port.disconnect();
    await port.send({ action: 'logout' });
  }
});

for (const [status, expectedAttempts] of [[403, 1], [503, 3]]) {
  test(`sleep pause HTTP ${status} stops after ${expectedAttempts} attempt(s)`, async () => {
    stored.sleepTimer = now;
    let attempts = 0;
    globalThis.fetch = async url => {
      if (new URL(url).pathname === '/v1/me/player/pause') {
        attempts++;
        return Response.json({ error: { status } }, { status });
      }
      return new Response(null, { status: 204 });
    };
    const bg = await worker();
    const port = bg.connect();
    try {
      for (let i = 0; i < expectedAttempts; i++) {
        await bg.fire('shardtune-sleep');
        now += 60_000;
      }
      await port.wait('sleep-cleared');
      expect(attempts).toBe(expectedAttempts);
      expect(bg.alarms.has('shardtune-sleep')).toBe(false);
      expect(stored.sleepTimer).toBeUndefined();
    } finally {
      port.disconnect();
      await port.send({ action: 'logout' });
    }
  });
}

test('a shared playlist reads one authenticated items page without ownership checks or playback writes', async () => {
  const id = '3cEYpjA9oz9GiPac4AsH4n', offset = 50, limit = 50;
  const items = { offset, limit, next: null, items: [], total: 50 };
  // Keep unrelated periodic playback reads out of this worker-port fixture.
  stored.playbackHold = { type: 'playback-blocked' };
  const calls = [];
  globalThis.fetch = async (url, options) => {
    expect(new URL(url).origin).toBe('https://api.spotify.com');
    expect(new URL(url).pathname).toBe('/v1/playlists/' + id + '/items');
    expect(new URL(url).searchParams.get('additional_types')).toBe('track,episode');
    expect(new URL(url).searchParams.get('offset')).toBe('50');
    expect(new URL(url).searchParams.get('limit')).toBe('50');
    expect(options.method || 'GET').toBe('GET');
    expect(options.headers.Authorization).toBe('Bearer fixture-access');
    calls.push(url);
    if (calls.length === 1) return Response.json(items);
    if (calls.length === 2) return new Response(null, { status: 403 });
    if (calls.length === 3) return new Response(null, { status: 404 });
    return waitResponse(125, 'QUOTA_EXCEEDED');
  };
  const port = (await worker()).connect();
  try {
    await port.wait('auth-success');
    const open = async (seq, playlistId = id) => {
      await port.send({ action: 'get-playlist-tracks', seq, playlistId, offset, limit });
      const response = port.messages.filter(m => m.type === 'playlist-tracks').at(-1)?.data;
      expect(response).toMatchObject({ seq, offset, playlistId });
      return response;
    };
    expect((await open(1, 'https://example.invalid/anything')).error).toMatch(/invalid.*ID/i);
    expect(calls).toHaveLength(0);
    expect((await open(2)).items).toEqual(items);
    expect(await open(3)).toMatchObject({ status: 403, error: expect.stringMatching(/access.*playlist/i) });
    expect(await open(4)).toMatchObject({ status: 404, error: expect.stringMatching(/not found|unavailable/i) });
    expect((await open(5)).error).toMatch(/quota.*3 min/i);
    expect((await open(6)).error).toMatch(/quota.*3 min/i);
    expect(calls).toHaveLength(4);
  } finally {
    await port.send({ action: 'logout' });
    port.disconnect();
  }
});
