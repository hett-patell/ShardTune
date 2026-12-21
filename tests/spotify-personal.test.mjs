import { afterEach, beforeEach, expect, test } from 'bun:test';

const realFetch = globalThis.fetch;
const realNow = Date.now;
const initialTime = 1_800_000_000_000;
let now;
let stored;
let instance = 0;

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
  globalThis.chrome = { storage: { local } };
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

test('quota blocks the operation across playlist IDs and worker restarts, not unrelated reads', async () => {
  const spotify = await client();
  const requests = [];
  globalThis.fetch = async url => {
    const { pathname } = new URL(url);
    requests.push(pathname);
    return pathname.includes('/followed/') ? waitResponse(1800, 'QUOTA_EXCEEDED') : Response.json({ items: [] });
  };
  await expect(spotify.getPlaylistItems('followed')).rejects.toMatchObject({ status: 429, code: 'QUOTA_EXCEEDED', retryAt: now + 1_800_000 });
  const restarted = await client();
  await expect(restarted.getPlaylistItems('other')).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
  expect(await restarted.getUserPlaylists()).toEqual({ items: [] });
  now += 1_800_000;
  expect(await restarted.getPlaylistItems('other')).toEqual({ items: [] });
  expect(requests).toEqual(['/v1/playlists/followed/items', '/v1/me/playlists', '/v1/playlists/other/items']);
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
