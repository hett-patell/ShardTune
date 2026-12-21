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

test('visible dashboard and popup share playback reads, and disconnecting the last view stops them', async t => {
  const first = deferred();
  const h = await boot(t, () => h.calls.length === 1 ? first.promise : ok(trackState));
  const popup = await h.open();
  const dashboard = await h.open('shardtune-popup', 'dashboard/dashboard.html');
  const popupRead = popup.launch({ action:'get-state', requestId:'popup' });
  const dashboardRead = dashboard.launch({ action:'get-state', requestId:'dashboard' });
  await settle();
  assert.deepEqual(h.calls.map(route), [playerRoute]);
  first.resolve(ok(trackState));
  await Promise.all([popupRead, dashboardRead]);
  for (const [view, id] of [[popup,'popup'], [dashboard,'dashboard']]) {
    assert.ok(view.messages.some(m => m.type === 'state' && m.requestId === id));
  }
  await popup.close();
  await h.advance(15_000);
  assert.deepEqual(h.calls.map(route), [playerRoute, playerRoute]);
  assert.equal(dashboard.messages.filter(m => m.type === 'state').length, 2);
  await dashboard.close();
  await h.elapse(60_000);
  assert.equal(h.calls.length, 2);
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

test('an add-to-queue with a lost reply is not acknowledged or replayed without a second gesture', async t => {
  const h = await boot(t, r => {
    if (r.path === player && r.method === 'GET') return ok(trackState);
    if (r.path === queue && r.method === 'POST') {
      if (h.calls.filter(c=>c.path===queue && c.method==='POST').length > 1) return empty();
      throw new TypeError('connection lost after sending');
    }
    throw Error('unexpected route: '+route(r));
  });
  const p = await h.open();
  await p.send({ action:'get-state' });
  const intent = { action:'add-to-queue', uri:'spotify:track:intent', deviceId:'speaker' };
  await p.send({ ...intent, requestId:'first-click' });
  assert.equal(p.messages.some(m=>m.type==='queue-added'), false);
  const e = p.messages.find(m=>m.type==='error' && m.action===intent.action && m.requestId==='first-click');
  assert.equal(e?.code, 'offline');
  // Open polling, close, and reopen the popup. None is a second user gesture.
  await h.elapse(20_000);
  await p.close();
  await h.elapse(20_000);
  const reopened = await h.open();
  await reopened.send({ action:'get-state' });
  const posts = () => h.calls.filter(c=>c.url.hostname==='api.spotify.com' && c.method!=='GET');
  assert.equal(posts().length, 1);
  assert.equal(posts()[0].url.searchParams.get('uri'), intent.uri);
  assert.equal(h.calls.some(c=>c.url.hostname===tokenHost), false);
  await reopened.send({ ...intent, requestId:'second-click' });
  assert.equal(posts().length, 2);
  assert.deepEqual(reopened.messages.filter(m=>m.type==='queue-added').map(m=>m.requestId), ['second-click']);
  assert.equal(posts()[1].options.headers.Authorization, 'Bearer test_access');
  assert.deepEqual([...new Set(h.calls.map(route))].sort(), [playerRoute,'POST api.spotify.com/v1/me/player/queue'].sort());
});

test('one queue gesture that Spotify rejects with 401 is acknowledged once after renewal', async t => {
  const responses = [err(401, 'Expired access token'), ok(signed('renewed','renewed-access')), empty()];
  const h = await boot(t, () => responses.shift());
  const p = await h.open();
  await p.send({action:'add-to-queue', uri:'spotify:track:intent', deviceId:'speaker', requestId:'first-click'});
  assert.deepEqual(p.messages.filter(m=>m.requestId==='first-click').map(m=>m.type), ['queue-added']);
  assert.deepEqual(h.calls.map(route), ['POST api.spotify.com/v1/me/player/queue','POST accounts.spotify.com/api/token',
    'POST api.spotify.com/v1/me/player/queue']);
  assert.equal(h.calls[1].options.body.get('grant_type'), 'refresh_token');
  assert.equal(h.calls[0].url.searchParams.get('uri'), 'spotify:track:intent');
  assert.equal(h.calls[0].url.searchParams.get('device_id'), 'speaker');
  assert.equal(h.calls[2].url.href, h.calls[0].url.href);
  assert.deepEqual([h.calls[0].options.headers.Authorization, h.calls[2].options.headers.Authorization],
    ['Bearer test_access','Bearer renewed-access']);
});

for (const stop of ['close before 401','close during refresh','logout during refresh','change client during refresh']) {
  test('a pending write cannot retry after '+stop, async t => {
    const waiting = deferred(), early = stop === 'close before 401';
    const h = await boot(t, r => r.url.hostname === tokenHost ? waiting.promise :
      h.calls.length === 1 ? (early ? waiting.promise : err(401, 'Expired access token')) : empty());
    const p = await h.open(), pending = p.launch({action:'add-to-queue',uri:'spotify:track:intent',requestId:'old-command'});
    await settle();
    assert.deepEqual(h.calls.map(route), ['POST api.spotify.com/v1/me/player/queue',...(early?[]:['POST accounts.spotify.com/api/token'])]);
    if (stop.startsWith('close')) await p.close();
    else if (stop.startsWith('logout')) await p.send({action:'logout'});
    else await p.send({action:'set-client-id',clientId:'another-client'});
    waiting.resolve(early ? err(401, 'Expired access token') : ok(signed('renewed','renewed-access')));
    await pending; await settle();
    assert.deepEqual(h.calls.map(route), ['POST api.spotify.com/v1/me/player/queue',...(early?[]:['POST accounts.spotify.com/api/token'])]);
    assert.equal(p.messages.some(m=>m.type==='queue-added'), false);
    if (!early) assert.equal(h.data.access_token ?? null, stop.startsWith('close') ? 'renewed-access' : null);
  });
}

async function waitFor(check, message) {
  const deadline = performance.now() + 3000; // real time; the fixture deliberately freezes Date
  while (!check() && performance.now() < deadline) await settle();
  assert.ok(check(), message);
}

// Reuse only the state and redirect on the actual authorization URL. This
// covers the public popup/worker handshake without reaching Spotify.
async function beginConsent(p, h, code = 'mock-code') {
  const first = h.tabs.length;
  const login = p.launch({action:'authenticate'});
  const isConsent = tab => tab?.url?.startsWith('https://accounts.spotify.com/authorize?');
  await waitFor(()=>h.tabs.slice(first).some(isConsent), 'authorization tab must navigate to Accounts');
  const tabId = first + 1 + h.tabs.slice(first).findIndex(isConsent);
  const authorize = new URL(h.tabs[tabId-1].url);
  const callback = new URL(authorize.searchParams.get('redirect_uri'));
  callback.searchParams.set('state', authorize.searchParams.get('state'));
  callback.searchParams.set('code',code);
  const navigation = { tabId, frameId:0, url:callback.href };
  return {login, clientId:authorize.searchParams.get('client_id'), navigation,
    complete:()=>h.chrome.webNavigation.onBeforeNavigate.emit(navigation)};
}

test('starting replacement consent after eviction retires the old flow without closing a repurposed tab', async t => {
  const h = await boot(t, r => {
    const code = r.options.body.get('code');
    return ok(signed(code, code === 'replacement-code' ? 'new-access' : 'old-access'));
  }, {access_token:null, refresh_token:null});
  const original = await h.open(), old = await beginConsent(original,h,'old-code');
  h.tabs[old.navigation.tabId-1].url = 'https://example.org/draft';
  await original.close(); await h.restart();
  const popup = await h.open();
  const area = h.chrome.storage.local, get = area.get.bind(area);
  const hasStarted = deferred(), allowIdRead = deferred();
  let held = false;
  area.get = async keys => {
    if (keys === 'client_id' && !held) {
      held = true; hasStarted.resolve(); await allowIdRead.promise;
    }
    return get(keys);
  };
  const tabs = h.chrome.tabs, remove = tabs.remove.bind(tabs), removed = [];
  tabs.remove = id => { removed.push(id); return remove(id); };

  const pending = beginConsent(popup,h,'replacement-code');
  pending.catch(() => {});
  await hasStarted.promise;
  try {
    await old.complete(); await settle();
    assert.deepEqual(h.calls.map(route), []);
    assert.equal(popup.messages.some(m=>m.type==='auth-success' || m.type==='auth-error'), false);
    assert.deepEqual(removed,[]);
  } finally { allowIdRead.resolve(); }

  const replacement = await pending;
  await replacement.complete(); await replacement.login; await settle();
  assert.deepEqual(h.calls.map(r=>r.options.body.get('code')), ['replacement-code']);
  assert.equal(h.data.access_token,'new-access');
  assert.deepEqual(removed,[replacement.navigation.tabId]);
  assert.equal(popup.messages.filter(m=>m.type==='auth-success').length,1);
});

for (const first of ['close','callback']) {
  test('an observed PKCE callback wins overlapping tab removal, '+first+' first', async t => {
    const h = await boot(t, () => ok(signed('consent','approved')), {access_token:null, refresh_token:null});
    const popup = await h.open(), consent = await beginConsent(popup,h);
    const area = h.chrome.storage.session, original = area.remove.bind(area);
    const removing = deferred(), release = deferred();
    area.remove = async key => { removing.resolve(); await release.promise; return original(key); };
    // Model Chrome's session-storage IPC without relying on a scheduling delay.
    const close = () => h.chrome.tabs.onRemoved.emit(consent.navigation.tabId,{isWindowClosing:false});
    (first === 'close' ? close : consent.complete)();
    await removing.promise;
    (first === 'close' ? consent.complete : close)();
    h.chrome.webNavigation.onCommitted.emit(consent.navigation); // same redirect from a second lifecycle event
    release.resolve();
    await consent.login; await settle();
    assert.deepEqual(h.calls.map(route), ['POST accounts.spotify.com/api/token']);
    assert.equal(h.calls[0].options.body.get('code'),'mock-code');
    assert.equal(h.data.access_token,'approved');
    assert.deepEqual(popup.messages.filter(m=>m.type.startsWith('auth-')).map(m=>m.type), ['auth-success']);
  });
}

test('a true tab close cancels once; a navigation delivered only afterwards cannot revive consent', async t => {
  const h = await boot(t, () => ok(signed('consent','unexpected')), {access_token:null, refresh_token:null});
  const popup = await h.open(), consent = await beginConsent(popup,h);
  await h.chrome.tabs.onRemoved.emit(consent.navigation.tabId,{isWindowClosing:false});
  await consent.login;
  await consent.complete(); await settle();
  assert.equal(h.calls.length,0);
  assert.deepEqual(popup.messages.filter(m=>m.type.startsWith('auth-')).map(m=>[m.type,m.code]),
    [['auth-error','auth_cancelled']]);
});

test('a valid authorization denial is terminal without an exchange', async t => {
  const h = await boot(t, () => ok(signed('consent','unexpected')), {access_token:null, refresh_token:null});
  const popup = await h.open(), consent = await beginConsent(popup,h);
  const denied = new URL(consent.navigation.url);
  denied.searchParams.delete('code'); denied.searchParams.set('error','access_denied');
  await h.chrome.webNavigation.onBeforeNavigate.emit({...consent.navigation,url:denied.href});
  await consent.login;
  await consent.complete(); await settle();
  assert.equal(h.calls.length,0);
  assert.deepEqual(popup.messages.filter(m=>m.type.startsWith('auth-')).map(m=>[m.type,m.code]),
    [['auth-error','auth_cancelled']]);
});

test('a malformed return cannot leave the original sign-in waiting beyond its lifetime', async t => {
  const h = await boot(t, () => ok(signed('consent','unexpected')), {access_token:null, refresh_token:null});
  const popup = await h.open(), consent = await beginConsent(popup,h);
  const incomplete = new URL(consent.navigation.url);
  incomplete.searchParams.delete('code');
  await h.chrome.webNavigation.onBeforeNavigate.emit({...consent.navigation,url:incomplete.href});
  await settle();
  assert.equal(popup.messages.some(m=>m.type==='auth-error'),false,'a still-open handoff can receive a valid return');
  await h.advance(15*60_000);
  await consent.login;
  assert.equal(h.calls.length,0);
  assert.deepEqual(popup.messages.filter(m=>m.type.startsWith('auth-')).map(m=>[m.type,m.code]), [['auth-error','auth_cancelled']]);
});

for (const change of ['logout','set-client-id']) {
  test('a '+change+' while claiming a PKCE callback suppresses the stale exchange and result', async t => {
    const h = await boot(t, () => ok(signed('stale','unexpected')), {access_token:null, refresh_token:null});
    const popup = await h.open(), consent = await beginConsent(popup,h);
    const area = h.chrome.storage.session, original = area.remove.bind(area);
    const removing = deferred(), release = deferred();
    area.remove = async key => { removing.resolve(); await release.promise; return original(key); };
    consent.complete();
    await removing.promise;
    const action = popup.launch({action:change,clientId:'replacement-client'});
    await settle(); release.resolve(); await action; await consent.login;
    assert.equal(h.calls.length,0);
    assert.equal(h.data.access_token ?? null,null);
    assert.equal(popup.messages.some(m=>m.type==='auth-success' || m.type==='auth-error'),false);
  });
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

for (const minutes of [0, 10]) {
  test('401 recovery does not pause for a sleep timer that was ' + (minutes ? 'replaced' : 'cancelled'), async t => {
    const started = deferred(), grant = deferred();
    let pauses = 0;
    const h = await boot(t, r => {
      if (r.url.hostname === tokenHost) { started.resolve(); return grant.promise; }
      assert.equal(r.path, player + '/pause');
      return ++pauses === 1 ? err(401, 'expired') : empty();
    });
    const p = await h.open();
    await p.send({ action:'set-sleep', minutes:1 });
    await h.advance(60_000);
    const due = h.alarm('shardtune-sleep');
    await started.promise;
    await p.send({ action:'set-sleep', minutes });
    grant.resolve(ok(signed('rotated','renewed-access')));
    await due; await settle();
    assert.equal(h.data.access_token, 'renewed-access', 'a dispatched refresh still stores the rotated token');
    assert.equal(pauses, 1, 'rejected pause must not replay after a newer timer decision');
    assert.equal(h.alarms.get('shardtune-sleep')?.when, minutes ? START + 660_000 : undefined);
    assert.equal(p.messages.some(m => m.type === 'sleep-fired'), false);
  });
}

for (const [action, field, query] of [['volume','percent','volume_percent'], ['seek','positionMs','position_ms']]) {
  test('a late 401 cannot replay an older ' + action + ' setting', async t => {
    const older = deferred(), newer = deferred(), applied = [];
    const h = await boot(t, r => {
      if (r.url.hostname === tokenHost) return ok(signed('renewed','renewed-access'));
      if (r.path === player) return ok(trackState);
      const value = +r.url.searchParams.get(query);
      const bearer = new Headers(r.options.headers).get('Authorization');
      if (bearer === 'Bearer renewed-access') { applied.push(value); return empty(); }
      return value === 20 ? older.promise : newer.promise;
    });
    const p = await h.open();
    const first = p.launch({ action, [field]:20 });
    await settle();
    const second = p.launch({ action, [field]:80 });
    await settle();
    newer.resolve(err(401,'expired'));
    await second;
    older.resolve(err(401,'expired'));
    await first;
    assert.deepEqual(applied, [80]);
  });
}

for (const [label, from, to, value] of [
  ['device transfer', {action:'transfer',deviceId:'desktop'}, {action:'transfer',deviceId:'phone'}, body => body.device_ids[0]],
  ['play selection', {action:'play-playlist',contextUri:'spotify:playlist:old'}, {action:'play',uris:['spotify:track:new']}, body => body.context_uri ?? body.uris[0]],
]) {
  test('a late 401 cannot replay an older ' + label, async t => {
    const older = deferred(), newer = deferred(), applied = [];
    let firstFixture;
    const h = await boot(t, r => {
      if (r.url.hostname === tokenHost) return ok(signed('renewed','renewed-access'));
      if (r.method === 'GET') return ok(trackState);
      const target = value(JSON.parse(r.options.body));
      if (new Headers(r.options.headers).get('Authorization') === 'Bearer renewed-access') {
        applied.push(target);
        return empty();
      }
      firstFixture ??= target;
      return target === firstFixture ? older.promise : newer.promise;
    });
    const p = await h.open();
    const first = p.launch(from);
    await settle();
    const second = p.launch(to);
    await settle();
    newer.resolve(err(401,'expired'));
    await second;
    older.resolve(err(401,'expired'));
    await first;
    assert.deepEqual(applied, [to.deviceId ?? to.uris[0]]);
  });
}
