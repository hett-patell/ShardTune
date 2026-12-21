import * as spotify from './utils/spotify.js';
import * as storage from './utils/storage.js';
import { checkForUpdates, getUpdateInfo } from './utils/update.js';

const POPUP = 'shardtune-popup';
const SLEEP = 'shardtune-sleep';
const PLAYING_MS = 15_000, IDLE_MS = 45_000;
const ports = new Map(); // only popup ports; connecting alone subscribes to nothing
const cache = new Map(); // bounded, positive-only, memory-only, scoped to the current grant
const STALE = Symbol('superseded read');
let epoch = 0, flight = null, timer = null, manualHold = null, retryAt = 0;
let lastTrack, lastDevice, failures = 0, rateStrikes = 0, authInProgress = false, reportedAuthError = null;

function post(port, msg) {
  if (!ports.has(port)) return;
  try { port.postMessage(msg); } catch { forgetPort(port); }
}
function broadcast(msg) { for (const port of ports.keys()) post(port, msg); }
function correlation(msg) {
  const fields = {};
  if (msg.requestId !== undefined) fields.requestId = msg.requestId;
  if (msg.seq !== undefined) fields.seq = msg.seq;
  return fields;
}
function details(err) {
  const fields = {};
  for (const key of ['code','status','reason','limitScope','quotaScope','quotaFeature','retryAt','retryAfterMs']) {
    if (err?.[key] != null) fields[key] = err[key];
  }
  return fields;
}
function announceAuth(value, all = false) {
  for (const [port, s] of ports) {
    if ((all || s.subscribed) && s.auth !== value) {
      s.auth = value;
      post(port, {type: value ? 'auth-success' : 'auth-required'});
    }
  }
}
function hasSubscribers() { return [...ports.values()].some(s => s.subscribed); }
function cancelTimer() { if (timer !== null) clearTimeout(timer); timer = null; }
function abandonPlayerRead() {
  const obsolete = flight;
  flight = null;
  obsolete?.controller.abort();
}
function invalidate(key) {
  const entry = cache.get(key);
  cache.delete(key);
  entry?.controller?.abort();
}
function forgetPort(port) {
  // A deliberate command may already have taken effect. Let its first attempt
  // finish, but do not renew and retry a rejected command for a vanished popup.
  ports.get(port)?.commands.abort();
  ports.delete(port);
  for (const [key, entry] of cache) {
    if (entry.readers?.delete(port) && entry.readers.size === 0) invalidate(key);
  }
  if (!hasSubscribers()) {
    cancelTimer();
    // An already-dispatched request can finish, but its result must neither
    // reach a later session, renew a token, or schedule a read after closure.
    abandonPlayerRead();
  }
}
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== POPUP) return;
  ports.set(port, {subscribed:false, auth:null, requests:[], commands:new AbortController()});
  port.onDisconnect.addListener(() => forgetPort(port));
  port.onMessage.addListener(msg => handleMessage(port, msg));
});

function resetAccount() {
  ++epoch;
  for (const key of cache.keys()) invalidate(key);
  cancelTimer();
  abandonPlayerRead();
  manualHold = null; retryAt = 0; failures = 0; rateStrikes = 0;
  lastTrack = undefined; lastDevice = undefined;
  for (const s of ports.values()) { s.auth = null; s.requests = []; }
}

// Only identical reads share a flight; the worker never queues or combines writes.
// Forgetting an entry also invalidates any response already in transit.
async function cached(port, key, ttl, load, force = false) {
  const previous = cache.get(key);
  if (previous?.pending) {
    previous.readers.add(port);
    return previous.pending;
  }
  if (!force && previous && previous.until > Date.now()) return previous.value;
  const account = epoch, entry = {controller:new AbortController(), readers:new Set([port])};
  cache.set(key, entry);
  entry.pending = (async () => {
    try {
      const value = await load({signal:entry.controller.signal});
      if (account !== epoch || cache.get(key) !== entry) throw STALE;
      entry.value = value;
      entry.until = Date.now() + ttl;
      return value;
    } catch (err) {
      if (account !== epoch || cache.get(key) !== entry) throw STALE;
      cache.delete(key);
      throw err;
    } finally {
      delete entry.pending; delete entry.readers; delete entry.controller;
      // Expired results are never returned. Bound completed entries even if many
      // different searches, tracks or playlist pages are viewed in one sitting.
      if (cache.size > 64) for (const [id, item] of cache) {
        if (!item.pending) cache.delete(id);
        if (cache.size <= 64) break;
      }
    }
  })();
  return entry.pending;
}

function stateMessage(message) {
  for (const [port, s] of ports) {
    if (!s.subscribed) continue;
    const requests = s.requests.splice(0);
    if (requests.length) {
      for (const request of requests) post(port, {...message, ...correlation(request)});
    } else post(port, message);
  }
}
function later(delay) {
  cancelTimer();
  if (!hasSubscribers() || manualHold) return;
  const wait = Math.min(2_147_483_647, Math.max(1, delay, retryAt - Date.now()));
  timer = setTimeout(() => {
    timer = null;
    if (Date.now() < retryAt) later(retryAt - Date.now());
    else poll();
  }, wait);
}
function observeLimit(err, playerRead = false) {
  // Only service-wide Web API throttling (or an ambiguous pre-upgrade gate)
  // from another action may postpone a subscribed player's independent read.
  if (!playerRead && err?.limitScope && !['web-api','legacy'].includes(err.limitScope)) return;
  if (playerRead && err?.reason === 'QUOTA_EXCEEDED' && err.quotaScope === 'player' && err.limitScope === 'endpoint') {
    manualHold = err;
    cancelTimer(); // only a real player endpoint quota can latch playback
  }
  if (err?.retryAt || err?.retryAfterMs) {
    retryAt = Math.max(retryAt, err.retryAt || (Date.now() + err.retryAfterMs));
    if (timer !== null) later(retryAt - Date.now());
  }
}
function authError(err) { return err?.code === 'auth_required'; }

function poll() {
  if (!hasSubscribers() || manualHold) return;
  if (flight) return flight.promise;
  cancelTimer();
  const run = {controller:new AbortController()};
  flight = run;
  const current = () => flight === run && hasSubscribers();
  run.promise = (async () => {
    try {
      // Local presence lets us show the connected view even if the first API
      // read is forbidden, offline or limited. Never use it to grant API access.
      const creds = await storage.getAll(['access_token','refresh_token']);
      if (!current()) return;
      if (!creds.access_token && !creds.refresh_token) {
        // Already signed out on a cold start is not an account change. Do not
        // discard simultaneous, local replies such as the configured Client ID.
        if (cache.size || lastTrack !== undefined || [...ports.values()].some(s => s.auth === true)) resetAccount();
        for (const s of ports.values()) s.requests.length = 0;
        announceAuth(false, true); return;
      }
      announceAuth(true);
      const state = await spotify.getPlayerState({signal:run.controller.signal});
      if (!current()) return;
      const track = state?.item?.id ?? state?.item?.uri ?? null;
      const device = state?.device?.id ?? null;
      if (lastTrack !== undefined && track !== lastTrack) invalidate('queue');
      if (lastDevice !== undefined && device !== lastDevice) invalidate('devices');
      lastTrack = track; lastDevice = device; failures = 0; rateStrikes = 0;
      stateMessage({type:'state', data:state});
      later(state?.is_playing ? PLAYING_MS : IDLE_MS);
    } catch (err) {
      if (!current()) return;
      observeLimit(err,true);
      if (authError(err)) {
        resetAccount(); announceAuth(false, true); return;
      }
      // A server repeatedly granting a one-second Retry-After must not turn
      // into an unbounded one-second poll. At most three consecutive limited
      // attempts, including the original; the next one needs a fresh gesture.
      const limited = err.code === 'rate_limited';
      rateStrikes = limited ? rateStrikes + 1 : 0;
      if (limited && rateStrikes >= 3) manualHold = err;
      stateMessage({type:'error',action:'get-state',data:err.message,...details(err),automaticPaused:!!manualHold});
      if (manualHold || err.status === 403 || err.code === 'not_found') return;
      // For ordinary 429s resume only after Retry-After; transient failures
      // reduce the cadence. No timer or alarm is ever created with no popup.
      later(retryAt > Date.now() ? retryAt - Date.now() :
        Math.min(120_000, PLAYING_MS * 2 ** Math.min(++failures, 3)));
    } finally { if (flight === run) flight = null; }
  })();
  return run.promise;
}

async function askForState(port, msg) {
  const s = ports.get(port);
  s.subscribed = true;
  if (manualHold && retryAt > Date.now()) {
    const account = epoch, held = manualHold;
    const creds = await storage.getAll(['access_token','refresh_token']);
    if (account !== epoch || !ports.has(port)) return;
    if (!creds.access_token && !creds.refresh_token) { announceAuth(false,true); return; }
    announceAuth(true);
    post(port, {type:'error',action:'get-state',data:held.message,...details(held),
      retryAt,retryAfterMs:retryAt-Date.now(),automaticPaused:true,...correlation(msg)});
    return;
  }
  // A click on Refresh or a newly opened popup is explicit; an elapsed
  // cooldown by itself never lifts a QUOTA_EXCEEDED stop.
  if (manualHold) { manualHold = null; rateStrikes = 0; }
  s.requests.push(msg);
  return poll();
}

// A successful write changes the state a pending GET represents. Schedule just
// one trailing snapshot for subscribed popups; commands still work without one.
function afterTransport(action) {
  if (['play','play-playlist','next','previous','transfer','shuffle','repeat'].includes(action)) invalidate('queue');
  if (action === 'transfer') invalidate('devices');
  abandonPlayerRead();
  later(400);
}
function requirePage(data) {
  if (!Array.isArray(data?.items) || (!data.items.length && data.total > 0)) {
    throw Object.assign(new Error('Playlist items are unavailable.'), {code:'unavailable'});
  }
  return data;
}
function errReply(port, msg, err) {
  const info = {...details(err),...correlation(msg)};
  if (msg.trackId !== undefined) info.trackId = msg.trackId;
  const message = err.message || 'Spotify request failed.';
  if (msg.action === 'get-playlist-tracks') {
    post(port, {type:'playlist-tracks', action:msg.action, error:message,...info,
      data:{playlistId:msg.playlistId, contextUri:msg.contextUri,items:null,error:message,...info}});
  } else if (msg.action === 'get-playlists') {
    post(port,{type:'playlists',action:msg.action,data:null,error:message,...info});
  } else {
    post(port,{type:'error',action:msg.action,data:message,...info});
  }
}

const transport = {
  play:(m,s) => spotify.play(m.deviceId,m.uris,m.contextUri,m.offset,s),
  'play-playlist':(m,s) => spotify.play(m.deviceId,undefined,m.contextUri,undefined,s),
  pause:(_,s) => spotify.pause(s), next:(_,s) => spotify.next(s), previous:(_,s) => spotify.previous(s),
  seek:(m,s) => spotify.seek(m.positionMs,s), volume:(m,s) => spotify.setVolume(m.percent,s),
  shuffle:(m,s) => spotify.setShuffle(m.state,s), repeat:(m,s) => spotify.setRepeat(m.mode,s),
  transfer:(m,s) => spotify.transferPlayback(m.deviceId,true,s),
};

// A newer explicit selection supersedes a rejected older one, even across
// two open views. Additive commands such as skip and enqueue stay independent.
const replaceableAttempts = new Map();
const replaceableIntents = new Map([
  ['seek','seek'], ['volume','volume'], ['shuffle','shuffle'], ['repeat','repeat'],
  ['transfer','transfer'], ['play','playback'], ['play-playlist','playback'], ['pause','playback'],
]);
async function handleMessage(port, msg) {
  if (!ports.has(port) || typeof msg?.action !== 'string') return;
  const account = epoch, corr = correlation(msg), retrySignal = ports.get(port).commands.signal;
  const reply = (type, data) => { if (account === epoch) post(port,{type,data,...corr}); };
  const read = async (type,key,ttl,fn) => reply(type,await cached(port,key,ttl,fn,msg.force === true));
  const intent = replaceableIntents.get(msg.action);
  let attempt;
  try {
    if (Object.hasOwn(transport,msg.action)) {
      if (intent) {
        replaceableAttempts.get(intent)?.abort();
        attempt = new AbortController();
        replaceableAttempts.set(intent, attempt);
      }
      await transport[msg.action](msg, attempt ? AbortSignal.any([retrySignal, attempt.signal]) : retrySignal);
      if (account === epoch && !attempt?.signal.aborted) afterTransport(msg.action);
      return;
    }
    switch (msg.action) {
      case 'get-state': return await askForState(port,msg);
      case 'check-client-id': return reply('client-id-status',await spotify.hasClientId());
      case 'set-client-id': {
        const changed = await spotify.setClientId(msg.clientId);
        if (changed) { resetAccount(); await cancelSleep(); announceAuth(false,true); }
        post(port,{type:'client-id-saved',...corr}); return;
      }
      case 'authenticate': {
        if (authInProgress) return;
        authInProgress = true;
        try { await spotify.authenticate(); }
        catch (err) { if (account === epoch && err.code !== 'auth_superseded' && err !== reportedAuthError) broadcast({type:'auth-error',data:err.message,...details(err)}); }
        finally { authInProgress = false; reportedAuthError = null; }
        return;
      }
      case 'logout':
        resetAccount();
        await spotify.logout();
        // Older installations may still hold retired web-player credentials.
        // Clear secrets only on explicit sign-out, not during an upgrade.
        await storage.remove(['shardtune_web_token','shardtune_web_token_ts']);
        await cancelSleep();
        announceAuth(false,true);
        return;
      case 'get-queue':
        return await read('queue','queue',10_000,spotify.getQueue);
      case 'get-devices':
        return await read('devices','devices',15_000,spotify.getDevices);
      case 'get-playlists': {
        const limit = msg.limit || 50;
        return await read('playlists','playlists:'+limit,120_000,async options=>requirePage(await spotify.getUserPlaylists(limit,options)));
      }
      case 'get-playlist-tracks': {
        const {playlistId,contextUri} = msg, limit=msg.limit || 100;
        const items=await cached(port,JSON.stringify(['items',playlistId,limit]),60_000,
          async options=>requirePage(await spotify.getPlaylistItems(playlistId,limit,options)),msg.force === true);
        return reply('playlist-tracks',{playlistId,contextUri,items,...corr});
      }
      case 'check-saved': {
        const trackId = msg.trackId;
        const saved = await cached(port,'saved:'+trackId,60_000,async options=>{
          const result = await spotify.checkSavedTracks([trackId],options);
          if (typeof result?.[0] !== 'boolean') throw new Error('Saved status unavailable.');
          return result[0];
        },msg.force === true);
        return reply('saved-status',{trackId,saved});
      }
      case 'toggle-save': {
        const {trackId,saved} = msg;
        await (saved ? spotify.removeTrack(trackId,retrySignal) : spotify.saveTrack(trackId,retrySignal));
        if (account !== epoch) return;
        invalidate('saved:'+trackId);
        return reply('saved-status',{trackId,saved:!saved,toggled:true});
      }
      case 'search': {
        const {query,types,limit,offset} = msg;
        return await read('search-results',JSON.stringify(['search',query,types,limit,offset]),15_000,
          options=>spotify.search(query,types,limit,offset,options));
      }
      case 'add-to-queue':
        await spotify.addToQueue(msg.uri,msg.deviceId,retrySignal);
        if (account !== epoch) return;
        invalidate('queue');
        return reply('queue-added',{uri:msg.uri});
      case 'set-sleep': {
        const minutes = Number(msg.minutes);
        if (!Number.isFinite(minutes) || minutes < 0 || minutes > 480) throw new Error('Choose a sleep time of up to 8 hours.');
        if (minutes === 0) { await cancelSleep(); return; }
        const expiresAt = Date.now() + minutes * 60_000;
        const revision = reviseSleep();
        return await sequenceSleep(async () => {
          if (account !== epoch || revision !== sleepRevision) return;
          await chrome.alarms.create(SLEEP,{when:expiresAt});
          await storage.set('sleepTimer',expiresAt);
          if (account === epoch && revision === sleepRevision) broadcast({type:'sleep-set',data:{expiresAt}});
        });
      }
      case 'get-sleep': return reply('sleep-status',{expiresAt:await storage.get('sleepTimer')});
      case 'get-update-info': return reply('update-info',await getUpdateInfo());
      case 'check-for-updates': return reply('update-info',await checkForUpdates());
    }
  } catch (err) {
    if (account !== epoch || !ports.has(port) || attempt?.signal.aborted) return;
    if (err === STALE) {
      // The account is unchanged, but a command or newer snapshot invalidated
      // the resource. Finish the original request without painting stale data.
      errReply(port,msg,Object.assign(new Error('Playback changed while loading. Refresh to try again.'),{code:'superseded'}));
      return;
    }
    observeLimit(err);
    errReply(port,msg,err);
    if (authError(err)) { resetAccount(); announceAuth(false,true); }
  } finally {
    if (attempt && replaceableAttempts.get(intent) === attempt) replaceableAttempts.delete(intent);
  }
}

// The initiating popup commonly closes when Accounts opens. Grant completion
// is delivered by the durable OAuth handoff, including after worker eviction.
spotify.onAuthResult(async ({ok,error}) => {
  if (!ok) {
    if (authInProgress) reportedAuthError = error;
    broadcast({type:'auth-error',data:error.message,...details(error)});
    return;
  }
  resetAccount();
  // A newly authorized account must not inherit a previous account's timer.
  const account = epoch;
  await cancelSleep();
  if (account !== epoch) return;
  announceAuth(true,true);
  return poll(); // no subscribed popup => no Spotify request
});

// Serialize the local alarm record (not the HTTP request). Advancing the
// revision synchronously lets a newer arm/cancel revoke an older pending intent.
let sleepUpdates = Promise.resolve(), sleepRevision = 0, sleepAttempt = null;
function reviseSleep() {
  sleepAttempt?.abort();
  return ++sleepRevision;
}
function sequenceSleep(fn) {
  const operation = sleepUpdates.then(fn);
  sleepUpdates = operation.catch(() => {});
  return operation;
}
function cancelSleep() {
  const revision = reviseSleep();
  return sequenceSleep(async () => {
    await chrome.alarms.clear(SLEEP);
    await storage.remove('sleepTimer');
    if (revision === sleepRevision) broadcast({type:'sleep-cleared'});
  });
}
chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name !== SLEEP) return;
  const account = epoch, revision = sleepRevision;
  const current = () => account === epoch && revision === sleepRevision;
  const armed = await sequenceSleep(async () => {
    if (!current()) return false;
    const expiresAt = await storage.get('sleepTimer');
    if (!current() || !Number.isFinite(expiresAt) || expiresAt > Date.now()) return false;
    await storage.remove('sleepTimer');
    return current();
  });
  // The popup may re-arm the timer, log out, or authorize another account
  // while storage is suspended. Never send the old intent with the new grant.
  if (!armed || !current()) return;
  const attempt = new AbortController();
  sleepAttempt = attempt;
  try {
    await spotify.pause(attempt.signal, { cancelWithIntent:true });
    if (current()) { broadcast({type:'sleep-fired'}); afterTransport('pause'); }
  } catch (err) {
    if (!current()) return;
    observeLimit(err);
    broadcast({type:'sleep-cleared'});
    broadcast({type:'error',action:'set-sleep',data:err.message,...details(err)});
  } finally {
    if (sleepAttempt === attempt) sleepAttempt = null;
  }
});
chrome.commands.onCommand.addListener(async command => {
  const account = epoch;
  let readingPlayer = false;
  try {
    let action;
    if (command === 'toggle-playback') {
      readingPlayer = true;
      const state = await spotify.getPlayerState();
      readingPlayer = false;
      if (account !== epoch) return;
      action = state?.is_playing ? 'pause' : 'play';
    } else if (command === 'next-track') action = 'next';
    else if (command === 'prev-track') action = 'previous';
    else return;
    await transport[action]({});
    if (account === epoch) afterTransport(action);
  } catch (err) {
    if (account !== epoch) return;
    observeLimit(err,readingPlayer);
    broadcast({type:'error',action:command,data:err.message,...details(err)});
  }
});

// Chrome can lose an alarm across a browser restart. Re-arm an outstanding
// future sleep only; don't pause unexpectedly hours after a missed deadline.
function restoreSleep() {
  return sequenceSleep(async () => {
    const expiresAt = await storage.get('sleepTimer');
    if (!Number.isFinite(expiresAt) || await chrome.alarms.get(SLEEP)) return;
    if (expiresAt > Date.now()) await chrome.alarms.create(SLEEP,{when:expiresAt});
    else await storage.remove('sleepTimer');
  });
}
chrome.runtime.onStartup.addListener(restoreSleep);
chrome.runtime.onInstalled.addListener(restoreSleep);

// Remove obsolete repeating alarms on every worker spawn, without touching
// listening history/preferences. Late deliveries are ignored by the listener.
for (const legacy of ['shardtune-poll','shardtune-rate-limit']) chrome.alarms.clear(legacy);
