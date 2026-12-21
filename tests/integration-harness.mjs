import { registerHooks } from 'node:module';

// A fresh worker and all its relative imports share a generation, like a new
// Chrome worker realm. Nothing in the extension is mocked, only its platform.
registerHooks({ resolve(specifier, context, next) {
  const result = next(specifier, context);
  const generation = context.parentURL && new URL(context.parentURL).searchParams.get('workerFixture');
  if (generation && specifier.startsWith('.') && result.url.startsWith('file:')) {
    const url = new URL(result.url);
    url.searchParams.set('workerFixture', generation);
    return { ...result, url: url.href };
  }
  return result;
} });

export const START = 1_800_000_000_000;
export const settle = async () => {
  for (let i = 0; i < 3; ++i) await new Promise(setImmediate);
};
export const ok = body => Response.json(body);
export const err = (status, message, reason, headers) =>
  Response.json({ error: { status, message, ...(reason && { reason }) } }, { status, headers });
export function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
export const trackState = {
  is_playing: true, progress_ms: 1200, device: { id:'speaker', is_active:true },
  item: { id:'track1', type:'track', uri:'spotify:track:track1', name:'Song',
    artists:[], duration_ms:180000, album:{images:[]} }
};

function event() {
  const listeners = new Set();
  return { addListener: f => listeners.add(f), removeListener: f => listeners.delete(f),
    emit: (...args) => Promise.all([...listeners].map(f => f(...args))) };
}
function storageArea(data, name, changed) {
  return {
    async get(keys) {
      if (keys == null) return structuredClone(data);
      const defaults = typeof keys === 'object' && !Array.isArray(keys) ? keys : {};
      const result = { ...defaults };
      for (const k of typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys)) {
        if (Object.hasOwn(data, k)) result[k] = data[k];
      }
      return structuredClone(result);
    },
    async set(values) {
      const edits = {};
      for (const [k, v] of Object.entries(structuredClone(values))) {
        edits[k] = { oldValue: data[k], newValue: v };
        data[k] = v;
      }
      await changed.emit(edits, name);
    },
    async remove(keys) {
      const edits = {};
      for (const k of [].concat(keys)) if (Object.hasOwn(data, k)) {
        edits[k] = { oldValue: data[k] };
        delete data[k];
      }
      if (Object.keys(edits).length) await changed.emit(edits, name);
    }
  };
}
let generation = 0;
export async function boot(t, respond = () => ok(trackState), values = {}) {
  const clockApis = ['setTimeout', 'setInterval', 'Date'];
  t.mock.timers.enable({ apis: clockApis, now: START });
  const calls = [], tabs = [], alarms = new Map(), session = {};
  const data = { client_id:'test_client', access_token:'test_access', refresh_token:'test_refresh',
    expires_at:START+86_400_000, streak:{old:17}, peakHours:[1], musicMemory:{old:1}, ...values };
  function schedule(name, spec) {
    const scheduledTime = spec.when ?? Date.now() + (spec.delayInMinutes ?? spec.periodInMinutes) * 60_000;
    alarms.set(name, { ...spec, name, scheduledTime });
  }
  schedule('shardtune-poll', { periodInMinutes: 1 });
  schedule('shardtune-rate-limit', { when: START + 1000 });
  let chrome;
  const oldChrome = globalThis.chrome;
  t.after(() => { if (oldChrome === undefined) delete globalThis.chrome; else globalThis.chrome = oldChrome; });
  // No request can reach a real service. Record attempts before the mock handles them.
  t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = new URL(input);
    const req = { url, path: url.pathname.replace(/^\/v1/, ''), method: options.method || 'GET', options };
    calls.push(req);
    return respond(req);
  });
  async function loadWorker() {
    const changed = event();
    chrome = {
      runtime:{id:'test-id',getURL:path=>'chrome-extension://test-id/'+path,
        getManifest:()=>({version:'1.4.0'}), onConnect:event(),onInstalled:event(),onStartup:event()},
      alarms:{onAlarm:event(),create:async (name, spec)=>schedule(name, spec),clear:async name=>alarms.delete(name),
        get:async name=>alarms.get(name)},
      commands:{onCommand:event()}, webNavigation:{onBeforeNavigate:event(),onCommitted:event(),onErrorOccurred:event()},
      tabs:{onRemoved:event(),create(info, callback) {
        tabs.push(info);
        const tab={id:tabs.length};
        if (callback) callback(tab);
        return Promise.resolve(tab);
      }, async update(id, info) {
        Object.assign(tabs[id - 1], info);
        return { id, ...tabs[id - 1] };
      }, async remove(id) {
        const removed = chrome.tabs.onRemoved;
        setImmediate(() => removed.emit(id, { isWindowClosing:false }));
      }},
      storage:{onChanged:changed, local:storageArea(data,'local',changed), session:storageArea(session,'session',changed)}
    };
    globalThis.chrome = chrome;
    await import('../background.js?workerFixture=' + ++generation);
    await settle();
  }
  await loadWorker();
  async function open(name = 'shardtune-popup', page = 'popup/popup.html') {
    const messages = [];
    const port = {name, sender:{id:chrome.runtime.id,url:chrome.runtime.getURL(page)},
      onMessage:event(),onDisconnect:event(),postMessage:m=>messages.push(structuredClone(m)),
      disconnect:()=>port.onDisconnect.emit()};
    await chrome.runtime.onConnect.emit(port);
    await settle();
    return {messages, send:async msg=>{await port.onMessage.emit(msg); await settle();},
      launch:msg=>port.onMessage.emit(msg), close:async()=>{await port.disconnect(); await settle();}};
  }
  const advance = async ms => { t.mock.timers.tick(ms); await settle(); };
  async function alarm(name) { await chrome.alarms.onAlarm.emit({name}); await settle(); }
  // Deliver scheduled alarms as well as JS timers. Small steps allow async
  // poll completion and re-scheduling between ticks; a single hour-long tick doesn't.
  async function elapse(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const next = Math.min(end, Date.now()+5000, ...[...alarms.values()].map(a=>a.scheduledTime));
      await advance(Math.max(0, next-Date.now()));
      for (const [name, a] of [...alarms]) if (a.scheduledTime <= Date.now() && alarms.get(name) === a) {
        if (a.periodInMinutes) schedule(name, {periodInMinutes:a.periodInMinutes});
        else alarms.delete(name);
        await alarm(name);
      }
    }
  }
  async function restart() {
    // Drop listeners, timers, module-scope caches and ports, but preserve both
    // storage areas and alarms (a worker eviction, not a whole browser restart).
    const now = Date.now();
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: clockApis, now });
    await loadWorker();
  }
  return {calls, tabs, alarms, data, get chrome() { return chrome; }, open, advance, elapse, alarm, restart,
    shortcut:async name=>{await chrome.commands.onCommand.emit(name); await settle();}};
}
