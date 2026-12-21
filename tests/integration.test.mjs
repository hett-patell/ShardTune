import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, deferred, err, ok, settle, START, trackState } from './integration-harness.mjs';

// Exercise public popup messages through the real service worker and Web API
// client. These are synthetic accounts: all attempts end at the fetch stub.
const player = '/me/player', queue = '/me/player/queue';
const empty = () => new Response(null, { status: 204 });
const signed = (id, token) => ({ access_token: token, refresh_token: id + '-grant', expires_in: 3600 });
const route = ({ method, url }) => method + ' ' + url.hostname + url.pathname;
const track = id => ({ ...trackState, item: { ...trackState.item, id, name: id, uri:'spotify:track:'+id } });
const tokenHost = 'accounts.spotify.com';
const playerRoute = 'GET api.spotify.com/v1/me/player';

test('one hour with the popup closed: zero Spotify fetches, even when the access token expires', async t => {
  const h = await boot(t, r => r.url.hostname===tokenHost ? ok(signed('renewed','renewed-access')) :
    r.path===player ? ok(trackState) : ok([]), { expires_at: START + 6*60_000 });
  const p = await h.open();
  await p.send({ action:'get-state' });
  assert.ok(h.calls.some(c=>route(c)===playerRoute)); // prove accounting before the idle window
  const beforeClose = h.calls.length;
  await p.close();
  await h.chrome.runtime.onStartup.emit();
  await h.alarm('shardtune-poll'); // a delivery already enqueued before the upgrade
  await h.elapse(30*60_000);
  await h.restart();                // normal MV3 worker eviction in the closed-popup window
  await h.alarm('shardtune-rate-limit');
  await h.elapse(30*60_000);
  assert.equal(Date.now(), START + 60*60_000);
  assert.deepEqual(h.calls.slice(beforeClose).map(route), [], 'no polling, refresh, or other follow-up request');
  assert.equal(h.tabs.length, 0);
});

test('visible playback: forbidden, service failure and malformed success are errors, not idle or logout', async t => {
  const responses = [
    ok(trackState), err(403, 'Restricted by Spotify', 'PREMIUM_REQUIRED'),
    err(503, 'Service unavailable'), new Response('truncated {', { status:200 }), empty()
  ];
  const h = await boot(t, () => responses.shift());
  const p = await h.open();
  for (const requestId of ['visible','forbidden','outage','malformed','confirmed-idle']) {
    await p.send({ action:'get-state', requestId });
  }
  assert.deepEqual(p.messages.filter(m=>m.type==='state').map(m=>[m.requestId, m.data?.item?.id ?? null]),
    [['visible','track1'],['confirmed-idle',null]]);
  assert.deepEqual(p.messages.filter(m=>m.type==='error').map(m=>[m.requestId,m.action,m.status,m.code]),
    [['forbidden','get-state',403,'forbidden'],['outage','get-state',503,'unavailable'],
      ['malformed','get-state',200,'unavailable']]);
  assert.equal(p.messages.find(m=>m.requestId==='forbidden').reason, 'PREMIUM_REQUIRED');
  assert.equal(p.messages.some(m=>m.type==='auth-required'), false);
  assert.equal(h.data.refresh_token, 'test_refresh');
  assert.deepEqual(h.calls.map(route), Array(5).fill(playerRoute));
});

test('an active Retry-After survives worker eviction; only a newly visible session resumes the player', async t => {
  const responses = [ok(trackState), err(429, 'Too many requests', 'RATE_LIMITED', {'Retry-After':'90'}), empty()];
  const h = await boot(t, () => responses.shift());
  const first = await h.open();
  await first.send({ action:'get-state', requestId:'current' });
  await first.send({ action:'get-state', requestId:'limited' });
  const restricted = first.messages.find(m=>m.type==='error' && m.requestId==='limited');
  assert.equal(restricted?.reason, 'RATE_LIMITED');
  assert.equal(restricted.retryAt, START + 90_000);
  await first.close();
  await h.elapse(20_000);
  await h.restart();
  const reopened = await h.open();
  await reopened.send({ action:'get-state', requestId:'reopened' });
  const cachedLimit = reopened.messages.find(m=>m.type==='error' && m.requestId==='reopened');
  assert.equal(cachedLimit?.status, 429);
  assert.equal(cachedLimit.retryAt, restricted.retryAt);
  assert.equal(cachedLimit.retryAfterMs, 70_000);
  await h.elapse(69_999);
  assert.equal(h.calls.length, 2, 'no wire read while the previous worker’s cooldown is active');
  await h.elapse(1);
  assert.deepEqual(h.calls.map(route), Array(3).fill(playerRoute));
  assert.ok(reopened.messages.some(m=>m.type==='state' && m.data===null));
});

for (const failure of ['a lost reply', 'an expired bearer']) {
  test('an add-to-queue with '+ failure +' is not acknowledged or replayed without a second gesture', async t => {
    const h = await boot(t, r => {
      if (r.path === player && r.method === 'GET') return ok(trackState);
      if (r.url.hostname === tokenHost) return ok(signed('renewed','renewed-access'));
      if (r.path === queue && r.method === 'POST') {
        if (h.calls.filter(c=>c.path===queue && c.method==='POST').length > 1) return empty();
        if (failure === 'a lost reply') throw new TypeError('connection lost after sending');
        return err(401, 'Expired access token');
      }
      throw Error('unexpected route: '+route(r));
    });
    const p = await h.open();
    await p.send({ action:'get-state' });
    const intent = { action:'add-to-queue', uri:'spotify:track:intent', deviceId:'speaker' };
    await p.send({ ...intent, requestId:'first-click' });
    assert.equal(p.messages.some(m=>m.type==='queue-added'), false);
    const e = p.messages.find(m=>m.type==='error' && m.action===intent.action && m.requestId==='first-click');
    assert.equal(e?.code, failure==='a lost reply' ? 'offline' : 'command_not_replayed');
    // Open polling, close, and reopen the popup. None is a second user gesture.
    await h.elapse(20_000);
    await p.close();
    await h.elapse(20_000);
    const reopened = await h.open();
    await reopened.send({ action:'get-state' });
    const posts = () => h.calls.filter(c=>c.url.hostname==='api.spotify.com' && c.method!=='GET');
    assert.equal(posts().length, 1);
    assert.equal(posts()[0].url.searchParams.get('uri'), intent.uri);
    const refreshes = h.calls.filter(c=>c.url.hostname===tokenHost);
    assert.equal(refreshes.length, failure==='a lost reply' ? 0 : 1);
    if (refreshes.length) assert.equal(refreshes[0].options.body.get('grant_type'), 'refresh_token');
    await reopened.send({ ...intent, requestId:'second-click' });
    assert.equal(posts().length, 2);
    assert.deepEqual(reopened.messages.filter(m=>m.type==='queue-added').map(m=>m.requestId), ['second-click']);
    assert.equal(posts()[1].options.headers.Authorization, 'Bearer '+(failure==='a lost reply' ? 'test_access' : 'renewed-access'));
    assert.deepEqual([...new Set(h.calls.map(route))].sort(),
      [playerRoute,'POST api.spotify.com/v1/me/player/queue',...(refreshes.length?['POST accounts.spotify.com/api/token']:[])].sort());
  });
}

async function waitFor(check, message) {
  const deadline = performance.now() + 3000; // real time; the fixture deliberately freezes Date
  while (!check() && performance.now() < deadline) await settle();
  assert.ok(check(), message);
}

// Reuse only the state and redirect on the actual authorization URL. This
// covers the public popup/worker handshake without reaching Spotify.
async function beginConsent(p, h) {
  const first = h.tabs.length;
  const login = p.launch({action:'authenticate'});
  const isConsent = tab => tab?.url?.startsWith('https://accounts.spotify.com/authorize?');
  await waitFor(()=>h.tabs.slice(first).some(isConsent), 'authorization tab must navigate to Accounts');
  const tabId = first + 1 + h.tabs.slice(first).findIndex(isConsent);
  const authorize = new URL(h.tabs[tabId-1].url);
  const callback = new URL(authorize.searchParams.get('redirect_uri'));
  callback.searchParams.set('state', authorize.searchParams.get('state'));
  callback.searchParams.set('code','mock-code');
  const navigation = { tabId, frameId:0, url:callback.href };
  return {login, clientId:authorize.searchParams.get('client_id'), navigation,
    complete:()=>h.chrome.webNavigation.onBeforeNavigate.emit(navigation)};
}

for (const lateStatus of [200, 401]) {
  test('a delayed HTTP '+lateStatus+' from account A cannot supply player data or refresh credentials for account B', async t => {
    const late = deferred(), newId = 'b'.repeat(32);
    const h = await boot(t, r => {
      if (r.url.hostname === tokenHost) return ok(signed('account-b','access-b'));
      if (r.path === player && r.options.headers.Authorization === 'Bearer test_access') return late.promise;
      if (r.path === player && r.options.headers.Authorization === 'Bearer access-b') return ok(track('new-account-track'));
      throw Error('unexpected request: '+route(r));
    });
    const p = await h.open();
    const pending = p.launch({action:'get-state',requestId:'old-account'});
    await waitFor(()=>h.calls.length===1, 'old account player request must be in flight');
    await p.send({action:'set-client-id', clientId:newId, requestId:'new-client'});
    assert.equal(h.data.refresh_token ?? null, null);
    assert.ok(p.messages.some(m=>m.type==='auth-required'));
    const consent = await beginConsent(p, h);
    assert.equal(consent.clientId, newId);
    await consent.complete();
    await consent.login;
    await waitFor(()=>h.data.access_token==='access-b', 'new grant should be stored');
    const newSession = await h.open();
    await newSession.send({action:'get-state',requestId:'new-account'});
    const atSwitch = p.messages.length;
    late.resolve(lateStatus===200 ? ok(track('old-private-track')) : err(401, 'Old token rejected'));
    await pending;
    await settle();
    await newSession.send({action:'get-state',requestId:'after-old-response'});
    const accountMessages = [...p.messages.slice(atSwitch), ...newSession.messages];
    assert.equal(accountMessages.some(m=>m.type==='auth-required'), false);
    assert.equal(accountMessages.some(m=>m.type==='state' && m.data?.item?.id==='old-private-track'), false);
    assert.equal(newSession.messages.find(m=>m.requestId==='after-old-response')?.data?.item?.id, 'new-account-track');
    assert.equal(h.data.access_token, 'access-b');
    assert.equal(h.data.refresh_token, 'account-b-grant');
    assert.deepEqual(h.calls.filter(c=>c.url.hostname===tokenHost).map(c=>c.options.body.get('grant_type')),
      ['authorization_code'], 'old response must not trigger a refresh under the new grant');
    assert.ok(h.calls.every(c=>route(c)===playerRoute || route(c)==='POST accounts.spotify.com/api/token'));
  });
}


test('a different account using the same Client ID cannot inherit the cached queue or an armed sleep timer', async t => {
  const h = await boot(t, r => {
    if (r.url.hostname === tokenHost) return ok(signed('b','access-b'));
    if (r.path === queue && r.method === 'GET') {
      const id = r.options.headers.Authorization === 'Bearer access-b' ? 'new-queue' : 'old-private-queue';
      return ok({queue:[track(id).item]});
    }
    if (r.path === player && r.method === 'GET') return ok(trackState);
    return empty(); // an unexpected control would be visible in the log below
  });
  const p = await h.open();
  await p.send({ action:'get-queue', requestId:'old' });
  assert.equal(p.messages.find(m=>m.requestId==='old')?.data?.queue[0].id, 'old-private-queue');
  await p.send({ action:'set-sleep', minutes:5 });
  assert.ok(h.alarms.has('shardtune-sleep'));
  const consent = await beginConsent(p,h);
  assert.equal(consent.clientId, h.data.client_id);
  await consent.complete();
  await consent.login;
  const b = await h.open();
  await b.send({ action:'get-queue', requestId:'new' });
  assert.equal(b.messages.find(m=>m.requestId==='new')?.data?.queue[0].id, 'new-queue');
  assert.deepEqual(h.calls.filter(c=>c.path===queue).map(c=>c.options.headers.Authorization),
    ['Bearer test_access','Bearer access-b'], 'a cached response is private to its original grant');
  await p.close(); await b.close();
  await h.elapse(5*60_000);
  assert.equal(h.calls.filter(c=>c.url.hostname==='api.spotify.com' && c.method!=='GET').length, 0,
    'the previous account’s timer must not pause its replacement');
});

test('consent completes once after the opening popup and worker disappear, without a hidden player read', async t => {
  const h = await boot(t, r => r.url.hostname===tokenHost ? ok(signed('b','access-b')) : ok(track('new-track')),
    {access_token:null, refresh_token:null, expires_at:null});
  const p = await h.open();
  const consent = await beginConsent(p,h);
  await p.close();
  await h.restart(); // the transient popup and its original promise no longer own the callback
  await h.elapse(60_000);
  assert.equal(h.calls.length, 0);
  await consent.complete();
  await h.chrome.webNavigation.onCommitted.emit(consent.navigation); // Chrome may report a second matching event
  await waitFor(()=>h.data.access_token==='access-b', 'fresh worker should recover the authorized account');
  await h.elapse(60_000);
  assert.deepEqual(h.calls.map(route), ['POST accounts.spotify.com/api/token'],
    'a successful handoff does not subscribe the closed popup or exchange twice');
  const b = await h.open();
  await b.send({action:'get-state',requestId:'first-open'});
  assert.ok(b.messages.some(m=>m.type==='auth-success'));
  assert.equal(b.messages.find(m=>m.requestId==='first-open')?.data?.item?.id, 'new-track');
  assert.deepEqual(h.calls.map(route), ['POST accounts.spotify.com/api/token',playerRoute]);
});
