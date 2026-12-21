import assert from 'node:assert/strict';
import test from 'node:test';
import {boot, deferred, err, ok, settle, START, trackState} from './integration-harness.mjs';

const WEB = 'https://api.spotify.com/v1';
const TOKEN = 'https://accounts.spotify.com/api/token';
const quota = () => err(429, 'Quota exceeded', 'QUOTA_EXCEEDED', {'Retry-After':'60'});
const burst = () => err(429, 'Too many requests', null, {'Retry-After':'30'});
const limited = (reason, seconds) => e => e.code === 'rate_limited' && e.reason === reason && e.retryAfterMs === seconds * 1000;
let generation = 0;
async function transport() {
  const mod = await import('../utils/spotify-http.js?workerFixture=http-' + ++generation);
  return mod.createSpotifyTransport();
}

for (const [label, fail] of [['quota', quota], ['rate limit', burst]]) {
  test('Web API ' + label + ' cannot suppress an independent Accounts token exchange, even after eviction', async t => {
    const h = await boot(t, r => r.path === '/search' ? fail() : ok({}));
    const first = await transport();
    await assert.rejects(first.request(WEB + '/search?q=private-value'), e => e.status === 429);
    const cold = await transport();
    await assert.rejects(cold.request(WEB + '/search?q=two'), e => e.status === 429);
    assert.equal((await cold.request(TOKEN, {method:'POST'})).status, 200);
    assert.deepEqual(h.calls.map(r => r.url.hostname), ['api.spotify.com', 'accounts.spotify.com']);
    assert.ok(!JSON.stringify(h.data.spotify_rate_limit).includes('private-value'), 'never persist search terms');
  });
}

test('a limited token refresh neither blocks nor reschedules playback with an already valid bearer', async t => {
  const h = await boot(t, r => r.url.origin === 'https://accounts.spotify.com' ? burst() :
    r.path === '/search' ? err(401, 'Token rejected') : ok(trackState));
  const p = await h.open();
  await p.send({action:'get-state'});
  await p.send({action:'search', query:'test', seq:1});
  assert.equal(p.messages.find(m => m.action === 'search' && m.type === 'error')?.status, 429);
  await h.elapse(15_000);
  assert.equal(h.calls.filter(r => r.path === '/me/player').length, 2, 'subscribed player should refresh on schedule');
  await p.send({action:'search', query:'new', seq:2});
  assert.equal(h.calls.filter(r => r.url.href === TOKEN).length, 1, 'token endpoint itself still honors Retry-After');
});

test('a quota on an unrecognized Web API route falls back to a Web API-wide pause, not an Accounts pause', async t => {
  const h = await boot(t, r => r.path.startsWith('/future/') ? quota() : ok({}));
  const http = await transport();
  await assert.rejects(http.request(WEB + '/future/private-item'), limited('QUOTA_EXCEEDED', 60));
  await assert.rejects(http.request(WEB + '/me/player'), e => limited('QUOTA_EXCEEDED', 60)(e) && e.quotaScope !== 'player');
  assert.equal((await http.request(TOKEN, {method:'POST'})).status, 200);
  assert.deepEqual(h.calls.map(r => r.path), ['/future/private-item', '/api/token']);
  assert.ok(!JSON.stringify(h.data.spotify_rate_limit).includes('private-item'));
});

test('an ordinary Web API throttle still protects unrelated Web API endpoints', async t => {
  const h = await boot(t, r => r.path === '/search' ? burst() : ok({}));
  const http = await transport();
  await assert.rejects(http.request(WEB + '/search?q=one'), limited(null, 30));
  await assert.rejects(http.request(WEB + '/me/player'), limited(null, 30));
  await h.elapse(30_000);
  assert.equal((await http.request(WEB + '/me/player')).status, 200);
  assert.equal(h.calls.length, 2);
});

test('a legacy merged deadline of uncertain origin expires without becoming a permanent feature hold', async t => {
  const h = await boot(t, () => ok({}), {spotify_rate_limit:{retryAt:START+5000, reason:'QUOTA_EXCEEDED', quotaFeature:'other', quotaScope:'other'}});
  const cold = await transport();
  await assert.rejects(cold.request(WEB+'/me/player'), e => e.status === 429 && e.quotaScope !== 'player');
  await h.elapse(5000);
  assert.equal((await cold.request(WEB+'/me/player')).status, 200);
  assert.equal(h.calls.length, 1);
});

const developerHint = 'Check settings on https://developer.spotify.com/dashboard, the user may not be registered.';
for (const [label, response, reason] of [
  ['documented plain-text allowlist hint', () => new Response(developerHint, {status:403}), 'USER_NOT_REGISTERED'],
  ['documented hint inside a Web API error', () => err(403, developerHint), 'USER_NOT_REGISTERED'],
  ['unknown denial containing "registered"', () => err(403, 'Check with a registered developer'), undefined],
  ['unrelated auth challenge description', () => err(403, 'Forbidden', null, {'WWW-Authenticate':'Bearer error="other", error_description="not insufficient_scope"'}), undefined],
  ['WWW-Authenticate scope', () => err(403, 'Forbidden', null, {'WWW-Authenticate':'Bearer error="insufficient_scope"'}), 'INSUFFICIENT_SCOPE']
]) {
  test(label + ' across the worker port', async t => {
    const h = await boot(t, response);
    const p = await h.open();
    await p.send({action:'pause'});
    const denial = p.messages.find(m=>m.type==='error' && m.action==='pause');
    assert.equal(denial?.status, 403);
    assert.equal(denial?.reason, reason);
    assert.equal(h.calls.length, 1, 'a forbidden control is neither repeated nor followed by a token refresh');
  });
}

test('an Accounts 403 reports the authorization failure without leaking OAuth details or diagnosing a Web API allowlist', async t => {
  const h = await boot(t, () => Response.json({error:'access_denied', error_description:'private-grant-detail'}, {status:403}), {expires_at:START-1});
  const p = await h.open();
  await p.send({action:'get-state'});
  const denial = p.messages.find(m=>m.type==='error' && m.action==='get-state');
  assert.equal(denial?.code, 'authorization_forbidden');
  assert.doesNotMatch(JSON.stringify(denial), /private-grant-detail/);
  await h.elapse(240_000);
  assert.deepEqual(h.calls.map(r=>r.url.hostname), ['accounts.spotify.com'], 'no automatic retry for a denied grant');
});

test('method capitalization does not bypass an endpoint cooldown', async t => {
  const h = await boot(t, r => r.method === 'PUT' ? quota() : ok({}));
  const http = await transport(), url = WEB + '/me/player/volume?volume_percent=35';
  await assert.rejects(http.request(url, {method:'PUT'}), limited('QUOTA_EXCEEDED', 60));
  await assert.rejects(http.request(url, {method:'put'}), limited('QUOTA_EXCEEDED', 60));
  assert.equal(h.calls.length, 1);
});

test('overlapping reports for the same endpoint keep its longest deadline after restart', async t => {
  const first = deferred(), second = deferred();
  const h = await boot(t, r => r.url.searchParams.get('q') === 'one' ? first.promise : second.promise);
  const http = await transport();
  const a = http.request(WEB + '/search?q=one'), b = http.request(WEB + '/search?q=two');
  await settle();
  assert.equal(h.calls.length, 2, 'both requests reached the server before any limit was known');
  first.resolve(quota());
  await assert.rejects(a, limited('QUOTA_EXCEEDED', 60));
  second.resolve(err(429, 'Quota exceeded', 'QUOTA_EXCEEDED', {'Retry-After':'5'}));
  await assert.rejects(b, limited('QUOTA_EXCEEDED', 60));
  await h.elapse(10_000);
  const cold = await transport();
  await assert.rejects(cold.request(WEB+'/search?q=three'), limited('QUOTA_EXCEEDED', 50));
  assert.equal(h.calls.length, 2);
});

test('a direct endpoint quota reports the longer applicable service deadline, not an Accounts deadline', async t => {
  const player = deferred();
  const h = await boot(t, r => r.path === '/me/player' ? player.promise :
    r.url.href === TOKEN ? err(429, 'Accounts throttled', null, {'Retry-After':'180'}) :
    err(429, 'Web API throttled', null, {'Retry-After':'120'}));
  const http = await transport();
  const read = http.request(WEB + '/me/player');
  await settle();
  assert.deepEqual(h.calls.map(r => r.path), ['/me/player']);
  await assert.rejects(http.request(TOKEN, {method:'POST'}), limited(null, 180));
  await assert.rejects(http.request(WEB + '/search?q=one'), limited(null, 120));
  player.resolve(err(429, 'Player quota', 'QUOTA_EXCEEDED', {'Retry-After':'5'}));
  await assert.rejects(read, e => {
    assert.equal(e.retryAt, START + 120_000);
    assert.equal(e.retryAfterMs, 120_000);
    assert.equal(e.reason, 'QUOTA_EXCEEDED');
    assert.equal(e.quotaFeature, 'player');
    assert.equal(e.quotaScope, 'player');
    return true;
  });
  assert.equal(h.calls.length, 3);
});
