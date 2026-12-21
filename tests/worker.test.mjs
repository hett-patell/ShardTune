import test from 'node:test';
import assert from 'node:assert/strict';
import {boot, settle, ok, err, deferred, trackState, START} from './integration-harness.mjs';

// Observe actual tab readiness rather than racing WebCrypto's worker pool.
async function finishConsent(h, port, code) {
  const ready = deferred(), api = h.chrome.tabs, update = api.update;
  api.update = async (id, properties) => {
    const result = await update.call(api,id,properties);
    if (properties.url?.startsWith('https://accounts.spotify.com/')) ready.resolve({id,url:properties.url});
    return result;
  };
  try {
    const login = port.launch({action:'authenticate'});
    const opened = await Promise.race([ready.promise,login.then(()=>{throw new Error('No authorization tab');})]);
    const authUrl = new URL(opened.url), callback = new URL(authUrl.searchParams.get('redirect_uri'));
    callback.searchParams.set('state',authUrl.searchParams.get('state'));callback.searchParams.set('code',code);
    await h.chrome.webNavigation.onBeforeNavigate.emit({tabId:opened.id,frameId:0,url:callback.href});
    await login;await settle();
  } finally { api.update = update; }
}

test('cold starts and persisted legacy alarm deliveries perform zero remote reads; old listen data survives', async t=>{
  const h=await boot(t);
  await h.chrome.runtime.onInstalled.emit({reason:'update'});
  await h.chrome.runtime.onStartup.emit();
  await h.alarm('shardtune-poll'); await h.alarm('shardtune-rate-limit'); await h.advance(300_000);
  assert.equal(h.calls.length,0);
  assert.equal(h.alarms.has('shardtune-poll'),false);
  assert.equal(h.alarms.has('shardtune-rate-limit'),false);
  assert.deepEqual([h.data.streak,h.data.peakHours,h.data.musicMemory],[{old:17},[1],{old:1}]);
});

test('only an explicit popup subscription starts one player read; absence of playback does not fan out to devices',async t=>{
  const h=await boot(t,()=>new Response(null,{status:204}));
  const other=await h.open('dashboard'); await other.send({action:'get-state'});
  const p=await h.open(); await h.advance(60_000);
  assert.equal(h.calls.length,0);
  await p.send({action:'get-state'});
  assert.deepEqual(h.calls.map(r=>r.path),['/me/player']);
  assert.ok(p.messages.some(m=>m.type==='auth-success'));
  assert.ok(p.messages.some(m=>m.type==='state' && m.data===null));
  await p.close(); await h.advance(600_000); await h.alarm('shardtune-poll');
  assert.equal(h.calls.length,1);
});

test('overlapping player reads are single-flight, and completion after close cannot restart polling',async t=>{
  const wait=deferred(); const h=await boot(t,()=>wait.promise);
  const first=await h.open(), second=await h.open();
  const a=first.launch({action:'get-state'}), b=second.launch({action:'get-state'});
  await settle(); assert.equal(h.calls.length,1);
  await first.close(); await second.close();
  wait.resolve(ok(trackState)); await Promise.all([a,b]); await settle();
  await h.advance(360_000);
  assert.equal(h.calls.length,1); assert.equal(h.tabs.length,0);
});

test('keyboard commands and explicit sleep alarm work with popup closed, without trailing reads',async t=>{
  const h=await boot(t,r=>r.method==='GET'?ok(trackState):new Response(null,{status:204}));
  const p=await h.open(); await p.send({action:'set-sleep',minutes:5});
  assert.ok(h.alarms.has('shardtune-sleep')); await p.close();
  h.calls.length=0;
  await h.shortcut('toggle-playback'); await h.shortcut('next-track'); await h.shortcut('prev-track');
  await h.advance(300_000); await h.alarm('shardtune-sleep'); await h.advance(5000);
  assert.deepEqual(h.calls.map(r=>[r.method,r.path]),[
    ['GET','/me/player'],['PUT','/me/player/pause'],['POST','/me/player/next'],
    ['POST','/me/player/previous'],['PUT','/me/player/pause']]);
  assert.equal('sleepTimer' in h.data,false);
});

test('identical queue reads collapse per account and correlate each reply only to its requester',async t=>{
  const wait=deferred(); const h=await boot(t,r=>r.path==='/me/player/queue'?wait.promise:ok(trackState));
  const a=await h.open(), b=await h.open(); const x=a.launch({action:'get-queue',requestId:'x'});
  const y=b.launch({action:'get-queue',requestId:'y'}); await settle();
  assert.equal(h.calls.filter(c=>c.path==='/me/player/queue').length,1);
  wait.resolve(ok({queue:[]})); await Promise.all([x,y]); await settle();
  assert.deepEqual(a.messages.filter(m=>m.type==='queue').map(m=>m.requestId),['x']);
  assert.deepEqual(b.messages.filter(m=>m.type==='queue').map(m=>m.requestId),['y']);
  await a.send({action:'get-queue',requestId:'z'});
  assert.equal(h.calls.filter(c=>c.path==='/me/player/queue').length,1);
  assert.equal(a.messages.at(-1).requestId,'z');
});

test('playlist item read distinguishes unavailable, malformed, and confirmed empty, keeping request and playlist identity',async t=>{
  const responses=[err(403,'Not accessible'),ok({}),ok({items:[],total:0})];
  const h=await boot(t,r=>r.path.startsWith('/playlists/')?responses.shift():ok(trackState));
  const p=await h.open();
  for(const [i,id] of ['playlistA','playlistB','playlistC'].entries()){
    await p.send({action:'get-playlist-tracks',playlistId:id,contextUri:'spotify:playlist:'+id,requestId:i+1});
  }
  const msgs=p.messages.filter(m=>m.type==='playlist-tracks');
  assert.deepEqual(msgs.map(m=>[m.requestId,m.data.playlistId]),[[1,'playlistA'],[2,'playlistB'],[3,'playlistC']]);
  assert.equal(msgs[0].status,403); assert.equal(typeof msgs[0].data.error,'string'); assert.equal(msgs[0].data.items,null);
  assert.equal(typeof msgs[1].data.error,'string'); assert.equal(msgs[1].data.items,null);
  assert.equal(msgs[2].error,undefined); assert.deepEqual(msgs[2].data.items.items,[]);
});

test('logout invalidates late reads before another popup can receive or cache the prior account data',async t=>{
  const wait=deferred(); const h=await boot(t,r=>r.path==='/me/player/queue'?wait.promise:ok(trackState),
    {shardtune_web_token:'retired-token',shardtune_web_token_ts:START});
  const p=await h.open(), pending=p.launch({action:'get-queue',requestId:'old'});
  await settle(); await p.send({action:'logout'});
  wait.resolve(ok({queue:[{name:'private-old-track'}]})); await pending; await settle();
  assert.equal(p.messages.some(m=>m.type==='queue'),false);
  assert.ok(p.messages.some(m=>m.type==='auth-required'));
  assert.deepEqual(h.data.streak,{old:17});
  assert.equal('shardtune_web_token' in h.data,false);
  assert.equal('shardtune_web_token_ts' in h.data,false);
});

test('removed dashboard actions cannot fetch or alter any stored listening data',async t=>{
  const h=await boot(t,()=>ok({}),{shardtune_web_token:'retired-demo-token',shardtune_web_token_ts:1_800_000_000_000}); const p=await h.open();
  for (const action of ['get-friends','get-vibe-sync','get-analytics','get-history','get-top-items','get-music-memory','clear-analytics']) {
    await p.send({action});
  }
  assert.equal(h.calls.length,0); assert.equal(h.tabs.length,0);
  assert.deepEqual([h.data.streak,h.data.peakHours,h.data.musicMemory],[{old:17},[1],{old:1}]);
});

test('a visible popup refreshes just playback; an active track change expires the prior queue',async t=>{
  let song=0;
  const h=await boot(t,r=>r.path==='/me/player/queue'?ok({queue:[]}):
    ok({...trackState,item:{...trackState.item,id:'track'+(++song)}}));
  const p=await h.open(); await p.send({action:'get-state'});
  await p.send({action:'get-queue',requestId:1});
  await p.send({action:'get-state'}); // initiating a new read can detect a skip; automatic or explicit
  await p.send({action:'get-queue',requestId:2});
  assert.equal(h.calls.filter(r=>r.path==='/me/player/queue').length,2);
  const before=h.calls.length;
  await h.advance(20_000);
  assert.deepEqual(h.calls.slice(before).map(r=>r.path),['/me/player']);
  await p.close(); await h.advance(90_000); assert.equal(h.calls.length,before+1);
});

test('an ordinary 429 waits for Retry-After and resumes the open popup only',async t=>{
  let attempt=0;
  const h=await boot(t,()=> ++attempt===1?err(429,'Rate limited',null,{'Retry-After':'75'}):ok(trackState));
  const p=await h.open(); await p.send({action:'get-state'});
  const e=p.messages.find(m=>m.type==='error' && m.action==='get-state');
  assert.equal(e?.retryAfterMs,75000);
  await h.advance(74000); assert.equal(h.calls.length,1);
  await h.advance(1001); assert.equal(h.calls.length,2);
});

test('an endpoint quota on queue does not retry queue or permanently disable independent playback',async t=>{
  const h=await boot(t,r=>r.path==='/me/player/queue'?
    err(429,'Queue request quota','QUOTA_EXCEEDED',{'Retry-After':'10'}):ok(trackState));
  const p=await h.open(); await p.send({action:'get-state'}); await p.send({action:'get-queue',requestId:'q'});
  const e=p.messages.find(m=>m.action==='get-queue' && m.type==='error');
  assert.equal(e?.reason,'QUOTA_EXCEEDED');assert.equal(e?.requestId,'q');assert.equal(e?.quotaFeature,'queue');
  await h.advance(20_000);
  assert.deepEqual(h.calls.map(r=>r.path),['/me/player','/me/player/queue','/me/player']);
});

test('a playback quota stops scheduled playback reads even after its cooldown; only explicit refresh recovers',async t=>{
  let count=0;
  const h=await boot(t,()=>++count===1?err(429,'Player quota','QUOTA_EXCEEDED',{'Retry-After':'75'}):ok(trackState));
  const p=await h.open(); await p.send({action:'get-state'});
  assert.equal(p.messages.find(m=>m.action==='get-state' && m.type==='error')?.reason,'QUOTA_EXCEEDED');
  const second=await h.open(); await second.send({action:'get-state'});
  assert.ok(second.messages.some(m=>m.type==='auth-success'),'reported quota to a signed-in new popup');
  assert.equal(h.calls.length,1);
  await h.advance(180_000); assert.equal(h.calls.length,1);
  await p.send({action:'get-state'}); assert.equal(h.calls.length,2);
  assert.ok(p.messages.some(m=>m.type==='state'));
});

test('a command does not fan out, explicit queue refresh bypasses the cache, and writes invalidate it', async t=>{
  const h=await boot(t,r=>r.method==='GET'?ok({queue:[]}):new Response(null,{status:204}));
  const p=await h.open();
  await p.send({action:'get-queue',requestId:1});
  await p.send({action:'get-queue',requestId:2,force:true});
  await p.send({action:'add-to-queue',uri:'spotify:track:track1'});
  await p.send({action:'get-queue',requestId:3});
  assert.deepEqual(h.calls.map(r=>r.method),['GET','GET','POST','GET']);
  await p.close(); await h.advance(1000); assert.equal(h.calls.length,4);
});

test('startup restores only a previously armed future sleep alarm, never a stale playback command',async t=>{
  const h=await boot(t,()=>ok(trackState),{sleepTimer:START+90_000});
  await h.chrome.runtime.onStartup.emit();
  assert.equal(h.alarms.get('shardtune-sleep')?.when,START+90_000);
  assert.equal(h.calls.length,0);
  h.alarms.delete('shardtune-sleep');
  await h.advance(120_000); await h.chrome.runtime.onStartup.emit();
  assert.equal(h.alarms.has('shardtune-sleep'),false);
  assert.equal(h.data.sleepTimer,undefined);assert.equal(h.calls.length,0);
});

test('a delayed obsolete sleep event cannot pause a rearmed timer; over-eight-hour requests are rejected',async t=>{
  const h=await boot(t,()=>new Response(null,{status:204}));const p=await h.open();
  await p.send({action:'set-sleep',minutes:1});
  await h.advance(50_000);await p.send({action:'set-sleep',minutes:5});
  await h.advance(10_000);await h.alarm('shardtune-sleep');
  assert.equal(h.calls.length,0);assert.equal(h.data.sleepTimer,START+350_000);
  await p.send({action:'set-sleep',minutes:481,requestId:'bad'});
  assert.equal(p.messages.at(-1).type,'error');assert.equal(p.messages.at(-1).requestId,'bad');
  assert.equal(h.data.sleepTimer,START+350_000);
});

test('queue read invalidated within the same account completes for its requester without stale results or another fetch',async t=>{
  const wait=deferred();
  const h=await boot(t,r=>r.path==='/me/player/queue'?wait.promise:new Response(null,{status:204}));
  const p=await h.open(); const pending=p.launch({action:'get-queue',requestId:'old-snapshot'});
  await settle(); await p.send({action:'next'});wait.resolve(ok({queue:[{id:'old-track'}]}));
  await pending;await settle();
  const related=p.messages.filter(m=>m.requestId==='old-snapshot');
  assert.equal(related.length,1);assert.equal(related[0].type,'error');
  assert.equal(related[0].action,'get-queue');assert.equal(related[0].code,'superseded');
  assert.equal(h.calls.filter(r=>r.path==='/me/player/queue').length,1);
});

test('a subscription waiting on sign-in refreshes once when the user finishes authorization',async t=>{
  const h=await boot(t,r=>r.url.hostname==='accounts.spotify.com'?
    ok({access_token:'new-access',refresh_token:'new-grant',expires_in:3600}):ok(trackState),
  {access_token:null,refresh_token:null});
  const p=await h.open(); await p.send({action:'get-state'});
  assert.equal(p.messages.at(-1).type,'auth-required');
  await finishConsent(h,p,'mock-code');
  assert.equal(p.messages.filter(m=>m.type==='auth-success').length,1);
  assert.equal(p.messages.filter(m=>m.type==='state').length,1);
  assert.equal(h.calls.filter(r=>r.path==='/me/player').length,1);
});

test('a new popup during a non-player quota cooldown can recover its player automatically',async t=>{
  const h=await boot(t,r=>r.path==='/me/player/queue'?
    err(429,'Queue quota','QUOTA_EXCEEDED',{'Retry-After':'65'}):ok(trackState));
  const first=await h.open();await first.send({action:'get-queue'});await first.close();
  const p=await h.open();await p.send({action:'get-state'});await h.advance(65_001);
  assert.ok(p.messages.some(m=>m.type==='state'),'independent playback did not become permanently quota-latched');
  assert.ok(h.calls.filter(r=>r.path==='/me/player/queue').length===1);
});

test('consecutive ordinary 429s cannot drive an endless one-second poll loop; a manual refresh resumes it',async t=>{
  let recovered=false;
  const h=await boot(t,()=>recovered?ok(trackState):err(429,'Temporarily busy',null,{'Retry-After':'1'}));
  const p=await h.open();await p.send({action:'get-state'});await h.elapse(120_000);
  assert.equal(h.calls.length,3);
  assert.equal(p.messages.filter(m=>m.type==='error').at(-1).automaticPaused,true);
  recovered=true;await p.send({action:'get-state',force:true});await h.elapse(16_000);
  assert.ok(p.messages.some(m=>m.type==='state'));assert.equal(h.calls.length,5);
});

test('closing the last popup after a passive GET starts prevents its late 401 from refreshing or retrying',async t=>{
  const wait=deferred();
  const h=await boot(t,r=>r.url.hostname==='accounts.spotify.com'?
    ok({access_token:'refreshed',refresh_token:'fresh',expires_in:3600}):wait.promise);
  const p=await h.open(),read=p.launch({action:'get-state'});await settle();
  assert.equal(h.calls.length,1);await p.close();wait.resolve(err(401,'expired'));
  await read;await settle();await h.advance(300_000);
  assert.deepEqual(h.calls.map(r=>r.path),['/me/player']);
});

test('only a genuine 204 is idle; a JSON response missing playback state is not an empty player',async t=>{
  const h=await boot(t,()=>ok({})),p=await h.open();
  await p.send({action:'get-state',requestId:'malformed'});
  const result=p.messages.find(m=>m.requestId==='malformed');
  assert.equal(result?.type,'error');assert.equal(result?.code,'unavailable');
});

test('an already signed-out cold-start auth check cannot discard a slower Client ID status reply',async t=>{
  const h=await boot(t,()=>ok(trackState),{access_token:null,refresh_token:null});
  const gate=deferred(), store=h.chrome.storage.local, get=store.get.bind(store);
  store.get=async key=>{ if (key==='client_id') await gate.promise; return get(key); };
  const p=await h.open(), config=p.launch({action:'check-client-id',requestId:'setup'});
  await settle();await p.send({action:'get-state'});gate.resolve();await config;await settle();
  assert.ok(p.messages.some(m=>m.type==='auth-required'));
  assert.ok(p.messages.some(m=>m.type==='client-id-status' && m.requestId==='setup' && m.data===true));
  assert.equal(h.calls.length,0);
});

for(const [action,route,extra] of [
  ['get-queue','/me/player/queue',{}],['check-saved','/me/library/contains',{trackId:'track1'}],
  ['get-devices','/me/player/devices',{}],['get-profile','/me',{}],
  ['get-playlists','/me/playlists',{}],['get-playlist-tracks','/playlists/p1/items',{playlistId:'p1'}],
  ['search','/search',{query:'harbour'}]
]){
  test(action+' can finish neither an auth refresh nor a read retry after its last requester disconnects',async t=>{
    const wait=deferred();
    const h=await boot(t,r=>r.url.hostname==='accounts.spotify.com'?
      ok({access_token:'new',refresh_token:'new-refresh',expires_in:3600}):wait.promise);
    const a=await h.open(), b=await h.open();
    const first=a.launch({action,...extra,requestId:'a'}), second=b.launch({action,...extra,requestId:'b'});
    await settle();assert.deepEqual(h.calls.map(r=>r.path),[route]);
    await a.close();await b.close();wait.resolve(err(401,'expired'));
    await Promise.all([first,second]);await settle();
    assert.deepEqual(h.calls.map(r=>r.path),[route]);
  });
}

test('disconnecting one of two queue readers keeps the shared request alive for the other',async t=>{
  const wait=deferred();let reads=0;
  const h=await boot(t,r=>r.url.hostname==='accounts.spotify.com'?
    ok({access_token:'new',refresh_token:'new-refresh',expires_in:3600}):++reads===1?wait.promise:ok({queue:[]}));
  const a=await h.open(), b=await h.open();
  const left=a.launch({action:'get-queue',requestId:'left'}), right=b.launch({action:'get-queue',requestId:'right'});
  await settle();await a.close();wait.resolve(err(401,'expired'));
  await Promise.all([left,right]);await settle();
  assert.deepEqual(h.calls.map(r=>r.path),['/me/player/queue','/api/token','/me/player/queue']);
  assert.deepEqual(b.messages.filter(m=>m.type==='queue').map(m=>m.requestId),['right']);
  assert.equal(a.messages.some(m=>m.type==='queue'),false);
});

test('a due timer cannot pause a newly authorized account or remove its replacement timer',async t=>{
  const h=await boot(t,r=>r.url.hostname==='accounts.spotify.com'?
    ok({access_token:'account-B',refresh_token:'grant-B',expires_in:3600}):new Response(null,{status:204}));
  const p=await h.open();
  await p.send({action:'set-sleep',minutes:1});await h.advance(60_000);
  const started=deferred(), gate=deferred(), area=h.chrome.storage.local, remove=area.remove.bind(area);
  let held=false;
  area.remove=async keys=>{
    if(keys==='sleepTimer' && !held){held=true;started.resolve();await gate.promise;}
    return remove(keys);
  };
  const due=h.alarm('shardtune-sleep'); await started.promise;
  await finishConsent(h,p,'account-B-fixture');assert.equal(h.data.access_token,'account-B');
  const rearmed=p.launch({action:'set-sleep',minutes:3});await settle();gate.resolve();
  await Promise.all([due,rearmed]);await settle();
  assert.equal(h.calls.some(r=>r.path==='/me/player/pause'),false);
  assert.equal(h.data.sleepTimer,START+240_000);assert.equal(h.alarms.get('shardtune-sleep')?.when,START+240_000);
});
