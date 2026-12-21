import {fmt} from '../utils/dom.js';

const $ = id => document.getElementById(id);
const SPOTIFY = 'https://open.spotify.com/';
const UNKNOWN = '–:––';
const hasNumber = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const asText = s => typeof s === 'string' ? s : '';
const themeNames = new Set(['default','editorial-light','editorial-dark','terminal','signal-deck','record-sleeve','night-drive']);
const lists = {
  queue: {rows:$('queue-rows'), note:$('queue-note'), button:$('load-queue'), hint:'Load your queue to see what’s next.'},
  devices: {rows:$('device-rows'), note:$('device-note'), button:$('load-devices'), hint:'Load devices to choose where Spotify plays.'},
};
let port = null, closing = false, clock = null, ticket = 0, authenticated = false, verified = false;
let state = null, observed = 0, seeking = false, manualHold = null, playerRetryAt = 0, failedCover = '';
let queueKey, deviceKey, reconnectTimer=null, resumeTimer=null, backoff=500, subscribed=false;
const commandTickets = new Map();

function el(tag, cls, text) {
  const n = document.createElement(tag); if (cls) n.className=cls;
  if (text !== undefined) n.textContent=text;
  return n;
}
function safeLink(item) {
  // Accept only public Spotify item links; never navigate to a URL supplied by an arbitrary host.
  const types = 'track|episode|album|artist|playlist|show|audiobook|chapter';
  const uri = new RegExp('^spotify:('+types+'):([A-Za-z0-9]+)$').exec(asText(item?.uri));
  try {
    const u = new URL(item?.external_urls?.spotify);
    if (u.origin==='https://open.spotify.com' && !u.username && !u.password &&
        new RegExp('^/(?:intl-[A-Za-z-]+/)?(?:'+types+')/[A-Za-z0-9]+/?$').test(u.pathname)) return u.origin+u.pathname;
  } catch { /* URI fallback below */ }
  return uri ? SPOTIFY+uri[1]+'/'+uri[2] : null;
}
function anchored(item, name) {
  const href=safeLink(item); if (!href) return document.createTextNode(name);
  const a=el('a','',name); a.href=href; a.target='_blank'; a.rel='noopener noreferrer'; return a;
}
function imageURL(item) {
  const images=[item?.album?.images,item?.images,item?.show?.images].find(v=>Array.isArray(v) && v.length) || [];
  // Covers on the same Spotify image CDN as the popup fixtures; unknown artwork is optional.
  for (const im of images) { try {
    const u=new URL(im?.url);
    if (u.origin==='https://i.scdn.co' && !u.username && !u.password && u.pathname.startsWith('/image/')) return u.href;
  } catch { /* Skip untrusted/malformed media and retain the local placeholder. */ } }
  return null;
}
function credits(item) {
  return Array.isArray(item?.artists) && item.artists.length ? item.artists.filter(a=>asText(a?.name)) :
    asText(item?.show?.name) ? [item.show] : [];
}
function setCover(item) {
  const art=imageURL(item), hasArt=!!art && art!==failedCover;
  $('art-link').hidden=!hasArt; $('art-placeholder').toggleAttribute('hidden',hasArt);
  if (hasArt) {
    $('art-link').href=safeLink(item) || SPOTIFY;
    if ($('cover').getAttribute('src')!==art) $('cover').src=art;
  } else { $('art-link').removeAttribute('href'); $('cover').removeAttribute('src'); }
}
$('cover').addEventListener('error',()=>{ if ($('cover').getAttribute('src')) { failedCover=$('cover').getAttribute('src'); setCover(state?.item); } });
function note(text='', setup=false) {
  $('player-status').textContent=text; $('setup-link').hidden=!setup; $('player-note').hidden=!text && !setup;
}
function feedback(text='') { $('action-feedback').textContent=text; $('action-feedback').hidden=!text; }
function progress() {
  const total=state?.item?.duration_ms, p=state?.progress_ms, known=verified && hasNumber(total) && total>0 && hasNumber(p);
  if (seeking && known) return;
  const value=known ? Math.min(total,p+(state.is_playing===true ? Math.max(0,performance.now()-observed) : 0)) : 0;
  const slider=$('seek'); slider.max=hasNumber(total) && total>0 ? total : 1; slider.value=value;
  $('elapsed').textContent=known ? fmt(value) : UNKNOWN; $('duration').textContent=verified && hasNumber(total) ? fmt(total) : UNKNOWN;
  slider.style.setProperty('--fill',(known ? value/total*100 : 0)+'%');
  slider.setAttribute('aria-valuetext',known ? fmt(value)+' of '+fmt(total) : 'Unavailable');
}
function controls() {
  const d=state?.actions?.disallows || {}, device=state?.device;
  const blocked=!verified || !authenticated || !device || device.is_restricted===true || !state?.item;
  const playing=state?.is_playing===true, name=playing?'Pause':'Play', play=$('play');
  play.setAttribute('aria-label',name); play.title=name; play.querySelector('use').setAttribute('href','../popup/ui.svg#'+(playing?'pause':'play'));
  play.disabled=blocked || typeof state?.is_playing!=='boolean' || !!(playing ? d.pausing : d.resuming);
  $('previous').disabled=blocked || !!d.skipping_prev; $('next').disabled=blocked || !!d.skipping_next;
  $('seek').disabled=blocked || !!d.seeking || !hasNumber(state?.item?.duration_ms) || state.item.duration_ms===0 || !hasNumber(state?.progress_ms);
  $('refresh-state').disabled=document.visibilityState==='hidden' || playerRetryAt>Date.now();
  for (const [kind,l] of Object.entries(lists)) {
    l.button.disabled=!verified || !authenticated || l.pending!=null || l.retryAt>Date.now() || (kind==='queue' && !state?.item);
  }
}
function resetList(kind, hint=lists[kind].hint) {
  const l=lists[kind]; l.pending=null; l.read=false; l.retryAt=0; l.rows.replaceChildren(); l.note.textContent=hint;
  l.button.textContent='Load '+kind;
}
function clearPlayer(mode,title,description,setup=false) {
  verified=false; state=null; seeking=false; queueKey=deviceKey=undefined; commandTickets.clear();
  $('playback-mode').textContent=mode; $('playback-mode').dataset.playing='false'; $('song-title').textContent=title;
  $('byline').replaceChildren(); $('release').replaceChildren(); $('device-name').textContent=''; $('device-output').hidden=true;
  setCover(null); resetList('queue'); resetList('devices'); feedback(); note(description,setup); controls(); progress();
}
function acceptPlay(s) {
  if (s!==null && (!s || typeof s!=='object' || Array.isArray(s) || !('item' in s || 'device' in s || 'currently_playing_type' in s))) {
    clearPlayer('Unavailable','Playback unavailable','Spotify returned an unreadable player response. Try refreshing playback.'); return;
  }
  const item=s?.item, device=s?.device;
  const q=JSON.stringify([item?.uri || item?.id || item?.name || null, device?.id || null, s?.shuffle_state ?? null]);
  const dk=JSON.stringify([device?.id || null, device?.is_restricted ?? null, !!s?.actions?.disallows?.transferring_playback]);
  if (q!==queueKey) { seeking=false; resetList('queue',item ? lists.queue.hint : 'No playback to show a queue for.'); queueKey=q; }
  if (dk!==deviceKey) { resetList('devices'); deviceKey=dk; }
  verified=true; state=s; observed=performance.now(); manualHold=null; playerRetryAt=0;
  const isPlaying=s?.is_playing===true, ad=s?.currently_playing_type==='ad';
  $('playback-mode').textContent=item ? (typeof s.is_playing==='boolean' ? (isPlaying?'Playing':'Paused') : 'Playback') : ad ? 'Advertisement' : 'Idle';
  $('playback-mode').dataset.playing=String(!!item && isPlaying);
  $('song-title').replaceChildren(anchored(item,asText(item?.name) || (ad?'Ad playing':item?'Untitled item':'Nothing playing')));
  const artists=$('byline'); artists.replaceChildren(); credits(item).forEach((a,i)=>{if(i) artists.append(', '); artists.append(anchored(a,a.name));});
  $('release').replaceChildren(); if(asText(item?.album?.name)) $('release').append(anchored(item.album,item.album.name));
  $('device-name').textContent=asText(device?.name); $('device-output').hidden=!asText(device?.name);
  note(item || ad ? '' : 'Start playback in Spotify, or load Devices to find an available player.');
  setCover(item); controls(); progress();
}

function requestList(kind) {
  const l=lists[kind]; if(l.button.disabled) return;
  const id=++ticket, force=l.read; l.read=true; l.pending=id; l.rows.replaceChildren(); l.note.textContent='Loading '+kind+'…';
  l.button.textContent='Refresh '+kind; controls();
  send('get-'+kind,{requestId:id,...(force ? {force:true} : {})});
}
for(const kind of Object.keys(lists)) lists[kind].button.addEventListener('click',()=>requestList(kind));
function renderQueue(data) {
  const l=lists.queue, items=data?.queue;
  if (!Array.isArray(items)) { l.note.textContent='Spotify did not return a readable queue. Try refreshing.'; return; }
  l.note.textContent=items.length ? (state?.shuffle_state ? 'In Spotify’s order when loaded. Shuffle is on, so the order may change.' : 'In Spotify’s order when loaded.') : 'Your queue is empty.';
  items.forEach((item,i)=>{
    const row=el('li'), info=el('span','entry-info'), title=el('span','entry-title');
    title.append(anchored(item,asText(item?.name) || 'Unavailable item')); info.append(title);
    const by=credits(item).map(a=>a.name).join(', '); if(by) info.append(el('span','entry-detail',by));
    row.append(el('span','entry-index',String(i+1).padStart(2,'0')),info);
    if(hasNumber(item?.duration_ms)) row.append(el('span','entry-end',fmt(item.duration_ms)));
    l.rows.append(row);
  });
}
function renderDevices(data) {
  const l=lists.devices;
  if(!Array.isArray(data?.devices)) { l.note.textContent='Spotify did not return a readable device list. Try refreshing.'; return; }
  const devices=data.devices.filter(d=>d && typeof d==='object');
  l.note.textContent=devices.length ? 'Choose a device to start playback there.' : 'No devices found. Open Spotify on a device, then refresh.';
  devices.forEach(d=>{
    const name=asText(d.name) || 'Unnamed device', row=el('li'), info=el('span','entry-info');
    const current=d.is_active===true, restricted=d.is_restricted===true || !asText(d.id) || !!state?.actions?.disallows?.transferring_playback;
    const status=current ? 'Current device' : restricted ? 'Unavailable for control' : '';
    info.append(el('span','entry-title',name),el('span','entry-detail',[asText(d.type),status].filter(Boolean).join(' · '))); row.append(info);
    if(!current && !restricted) {
      const button=el('button','dash-button','Play here'); button.type='button'; button.setAttribute('aria-label','Play on '+name);
      button.addEventListener('click',()=>{ if(verified && !state?.actions?.disallows?.transferring_playback && row.isConnected) command('transfer',{deviceId:d.id}); });
      row.append(button);
    }
    l.rows.append(row);
  });
}
function errorText(m,subject) {
  if (m.reason==='PREMIUM_REQUIRED') return 'Spotify requires Premium for this action.';
  if (m.reason==='USER_NOT_REGISTERED') return 'Spotify denied access. Check that this account is on your app’s user allowlist.';
  if (m.reason==='INSUFFICIENT_SCOPE') return 'Spotify did not grant the access needed for '+subject+'. Reconnect through the toolbar popup.';
  if (m.status===429 || m.code==='rate_limited' || m.reason==='QUOTA_EXCEEDED') {
    const limit=m.reason==='QUOTA_EXCEEDED' ? 'Spotify’s quota for '+subject+' was reached.' : 'Spotify’s rate limit was reached.';
    return limit+(m.automaticPaused ? ' Automatic refresh is paused.' : '')+(retryAt(m)>Date.now() ? ' Try again after '+new Date(retryAt(m)).toLocaleTimeString()+'.' : ' Try again later.');
  }
  if (m.status===403 || m.code==='forbidden') return 'Spotify denied access to '+subject+' (403). Check your app’s allowlist, granted permissions and Premium eligibility.';
  if (m.status===404 || m.code==='not_found') return 'Spotify could not find an available player for '+subject+'. Open Spotify on a device and try again.';
  if (m.code==='offline' || m.code==='timeout') return 'Could not reach Spotify. Check your connection and try again.';
  return 'Spotify could not complete this request ('+subject+'). Try again.';
}
function retryAt(m) {return hasNumber(m.retryAt) ? m.retryAt : hasNumber(m.retryAfterMs) ? Date.now()+m.retryAfterMs : 0;}
function receive(m) {
  if (!m || typeof m!=='object') return;
  if (m.type==='auth-required' || m.type==='auth-success') {
    authenticated=m.type==='auth-success'; manualHold=null; playerRetryAt=0; failedCover='';
    if(authenticated) {
      clearPlayer('Connected','Checking playback…','Waiting for Spotify’s player update.');
      // A different grant can finish in another view while this port is waiting out an old limit.
      if (!subscribed) subscribe();
    }
    else clearPlayer('Signed out','Connect Spotify','Connect your account in ShardTune to use the player.',true);
    return;
  }
  if (m.type==='state' && authenticated) {acceptPlay(m.data);return;}
  if (m.type==='error' && m.action==='get-state') {
    const description=errorText(m,'playback'); playerRetryAt=retryAt(m);
    // A hidden, then reopened tab isn't a fresh user gesture to lift a provider stop.
    manualHold=(m.automaticPaused || m.status===403 || m.status===404) ? description : null;
    clearPlayer('Unavailable','Playback unavailable',description); return;
  }
  if (!authenticated || !verified) return;
  const kind=m.type==='error' ? ({'get-queue':'queue','get-devices':'devices'})[m.action] : m.type;
  if (kind==='queue' || kind==='devices') {
    const l=lists[kind]; if(l.pending==null || l.pending!==m.requestId) return;
    l.pending=null;
    if (m.type==='error') { l.retryAt=retryAt(m); l.note.textContent=errorText(m,kind); }
    else if(kind==='queue') renderQueue(m.data); else renderDevices(m.data);
    controls(); return;
  }
  if (m.type==='error' && commandTickets.has(m.action) && m.requestId===commandTickets.get(m.action)) {
    feedback(errorText(m,m.action)); commandTickets.delete(m.action);
  }
}
function send(action,fields={}) {
  if(port && !closing && document.visibilityState!=='hidden') {
    try { port.postMessage({action,...fields}); return true; } catch { /* Never replay a write. */ }
  }
  interrupted(); return false;
}
function command(action,fields={}) {
  if(!authenticated || !verified) return;
  feedback(); const requestId=++ticket; commandTickets.set(action,requestId); send(action,{...fields,requestId});
}
for(const action of ['previous','next']) $(action).addEventListener('click',()=>{if(!$(action).disabled) command(action);});
$('play').addEventListener('click',()=>{if(!$('play').disabled) command(state.is_playing?'pause':'play');});
$('seek').addEventListener('input',e=>{
  if(e.target.disabled) return; seeking=true;
  const v=Number(e.target.value); $('elapsed').textContent=fmt(v); e.target.setAttribute('aria-valuetext',fmt(v)+' of '+fmt(state.item.duration_ms));
  e.target.style.setProperty('--fill',(v/state.item.duration_ms*100)+'%');
});
$('seek').addEventListener('change',e=>{seeking=false;if(!e.target.disabled) command('seek',{positionMs:Math.max(0, Math.min(state.item.duration_ms,Number(e.target.value)))});});
$('seek').addEventListener('blur',()=>{seeking=false;});
function release() {
  const old=port; port=null; authenticated=false; subscribed=false; failedCover='';
  clearTimeout(reconnectTimer); clearTimeout(resumeTimer); reconnectTimer=resumeTimer=null;
  if(old) {try {old.disconnect();} catch { /* Already closed. */ }}
  clearInterval(clock); clock=null;
}
function interrupted() {
  release();
  if(closing || document.visibilityState==='hidden') return;
  clearPlayer('Disconnected','Connection interrupted',manualHold || 'Reconnecting to the player…');
  reconnectTimer=setTimeout(()=>connect(),backoff); backoff=Math.min(backoff*2,8000);
}
function subscribe(explicit=false) {
  clearTimeout(resumeTimer); resumeTimer=null; subscribed=true;
  return send('get-state',explicit?{force:true}:{});
}
function resumeAfterCooldown(p) {
  if(port!==p || manualHold || closing || document.visibilityState==='hidden') return;
  const remaining=playerRetryAt-Date.now();
  if(remaining>0) {
    resumeTimer=setTimeout(()=>resumeAfterCooldown(p),Math.min(remaining,2147483647)); return;
  }
  playerRetryAt=0; subscribe();
}
function connect(explicit=false) {
  if(closing || port || document.visibilityState==='hidden') return;
  clearTimeout(reconnectTimer); reconnectTimer=null;
  let p;
  try {p=chrome.runtime.connect({name:'shardtune-popup'});} catch {interrupted();return;}
  port=p; p.onMessage.addListener(m=>{if(port===p){backoff=500; receive(m);}});
  p.onDisconnect.addListener(()=>{
    void chrome.runtime.lastError; if(port!==p) return;
    interrupted();
  });
  // Local display clock only. The existing worker owns the single shared player poll.
  clock=setInterval(()=>{if(verified && state?.is_playing) progress(); controls();},500);
  if(!explicit && (manualHold || playerRetryAt>Date.now())) {
    clearPlayer('Unavailable','Playback unavailable',manualHold || 'Spotify asked us to wait. Playback will refresh after the cooldown.');
    if(!manualHold) resumeAfterCooldown(p);
    return;
  }
  clearPlayer('Connecting','Checking playback…','Checking your Spotify connection…');
  subscribe(explicit);
}
$('refresh-state').addEventListener('click',()=>{
  if(playerRetryAt>Date.now()) return;
  manualHold=null; playerRetryAt=0;
  if(port) subscribe(true); else connect(true);
});
function hide() {release();clearPlayer('Not connected','Waiting for playback','Return to the dashboard for a fresh update.');}
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden') hide();else connect();});
window.addEventListener('pagehide',()=>{closing=true;hide();});
window.addEventListener('pageshow',e=>{if(e.persisted){closing=false;connect();}});
let themeChanged=false;
function theme(value) {document.documentElement.dataset.theme=themeNames.has(value)?value:'default';}
chrome.storage.onChanged.addListener((changes,area)=>{if(area==='local' && changes.theme){themeChanged=true;theme(changes.theme.newValue);}});
chrome.storage.local.get('theme',prefs=>{if(!themeChanged) theme(prefs?.theme);});
connect();
