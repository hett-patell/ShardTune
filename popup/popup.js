import { fmt } from '../utils/dom.js';

const $ = id => document.getElementById(id);
const SPOTIFY = 'https://open.spotify.com/';
const REDIRECT = 'http://127.0.0.1:43827/spotify/callback';
const sheet = $('sheet');
const panels = ['search', 'devices', 'playlists', 'playlist', 'sleep', 'settings'];
const themeButtons = Array.from(document.querySelectorAll('.themes [data-theme-value]'));
const state = {
  screen: 'loading', panel: null, authenticated: false, playback: null, verified: false,
  observedAt: 0, progressBase: 0, queueKey: null, currentSaved: null, savedKey: null,
  queueRequest: null, deviceRequest: null, listRequest: null, playlist: null, itemsRequest: null,
  searchSeq: 0, searchTimer: null, expiresAt: null, returnTo: null, playlistOpener: null
};
let port = null, closing = false, reconnectTimer, backoff = 500, ticket = 0, toastTimer;
let manipulatingSeek = false, manipulatingVolume = false;
let latestSavedRequest = null, playerHold = null, resumedAuthenticatedPort = false;
const quotaHolds = new Set(); // separate opt-in retries for passive queue and library reads
let stateRetryAt = 0, hasClient = false, editingClient = false, failedArt = null, queueNeedsRefresh = false;

function text(id, value) { $(id).textContent = value; }
function show(id, yes) { $(id).hidden = !yes; }
function element(tag, cls, value) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (value != null) el.textContent = value;
  return el;
}
function empty(id, message) { $(id).replaceChildren(element('p', 'empty', message)); }
function label(button, name) { button.setAttribute('aria-label', name); button.title = name; }
function icon(button, name) { button.querySelector('use').setAttribute('href', 'ui.svg#' + name); }
function number(value) { return typeof value === 'number' && Number.isFinite(value); }
function safeImage(value) {
  try { const u = new URL(value); return u.protocol === 'https:' && !u.username && !u.password ? u.href : ''; }
  catch { return ''; }
}
function spotifyLink(entity) {
  const supplied = entity?.external_urls?.spotify;
  if (supplied) {
    try {
      const u = new URL(supplied);
      if (u.origin === 'https://open.spotify.com' && !u.username && !u.password) return u.href;
    } catch { /* Fall through to the public URI. */ }
  }
  const parts = /^spotify:(track|episode|artist|album|playlist|show|audiobook|chapter):([a-zA-Z0-9]+)$/.exec(entity?.uri || '');
  return parts ? SPOTIFY + parts[1] + '/' + parts[2] : null;
}
function sourceLink(a, href) { a.href = href || SPOTIFY; a.target = '_blank'; a.rel = 'noopener noreferrer'; }
function artistLine(item) {
  return (item?.artists || []).map(a => a?.name).filter(Boolean).join(', ') || item?.show?.name || '';
}
function safePlay(item) {
  return !!item && /^(spotify:(track|episode|artist|playlist):[a-zA-Z0-9]+)$/.test(item.uri || '') &&
    item.is_playable !== false && !item.is_local && !item.restrictions?.reason;
}
function flash(message) {
  const target = sheet.open ? 'sheet-feedback' : 'feedback';
  clearTimeout(toastTimer); show('feedback', false); show('sheet-feedback', false);
  text(target, message); show(target, true);
  toastTimer = setTimeout(() => show(target, false), 4000);
}
const playbackControls = new Set(['play','play-playlist','pause','next','previous','seek','volume','shuffle','repeat',
  'transfer','add-to-queue','toggle-playback','next-track','prev-track','set-sleep']);
function errorText(msg, what = 'This request') {
  const status = msg.status ?? msg.data?.status;
  const code = msg.code ?? msg.data?.code, reason = msg.reason ?? msg.data?.reason;
  const detail = typeof msg.error === 'string' ? msg.error : typeof msg.data === 'string' ? msg.data : msg.data?.error;
  if (code === 'authorization_forbidden') return 'Spotify denied the sign-in request (403). Check the app’s authorization settings in the Spotify Developer Dashboard.';
  if (reason === 'USER_NOT_REGISTERED') return 'Spotify says this account may not be registered for the app. Ask the app owner to check its allowlist in Developer Dashboard → User Management.';
  if (reason === 'INSUFFICIENT_SCOPE') return what + ' needs additional access. Disconnect and reconnect Spotify in Settings.';
  if (reason === 'PREMIUM_REQUIRED') return 'Spotify requires Premium for this action.';
  if (reason === 'QUOTA_EXCEEDED') {
    if(msg.automaticPaused && msg.quotaFeature==='player') return 'Spotify’s playback quota was exceeded. Automatic playback refresh is paused. Try again later.';
    if(msg.quotaFeature==='queue') return 'Spotify’s queue quota was reached. Use Refresh queue to try again later.';
    if(msg.quotaFeature==='saved') return 'Spotify’s saved-status quota was reached. Retry the saved status later.';
    return 'Spotify’s quota for this request was reached. Try again later.';
  }
  if (status === 429 || code === 'rate_limited') {
    const until = msg.retryAt || (msg.retryAfterMs ? Date.now() + msg.retryAfterMs : null);
    const delay = until && until > Date.now() ? ' Try again after ' + new Date(until).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit'}) + '.' : ' Try again later.';
    return 'Spotify rate limit reached.' + (msg.automaticPaused ? ' Automatic refresh is paused.' : '') + delay;
  }
  if (status === 403 || code === 'forbidden' || /\b403\b/.test(detail || '')) {
    const checks = 'Check the app’s user allowlist, the app owner’s Premium status, and the permissions granted to ShardTune.';
    const control = playbackControls.has(msg.action) ? ' Playback controls also require Premium on the playback account.' : '';
    return 'Spotify denied access to ' + what.toLowerCase() + ' (403). ' + checks + control;
  }
  if (status === 404 || code === 'not_found' || /\b404\b/.test(detail || '')) return what + ' is unavailable on Spotify.';
  if (code === 'offline') return 'Could not reach Spotify. Check your connection.';
  return detail || what + ' is unavailable.';
}

function send(action, fields = {}) {
  if (port) {
    try { port.postMessage({action, ...fields}); return true; } catch { /* Never replay commands. */ }
  }
  flash('The controller is reconnecting. Please try again.'); return false;
}
function connect(forceState = false) {
  if (closing || port || document.visibilityState === 'hidden') return;
  let p;
  try { p = chrome.runtime.connect({name:'shardtune-popup'}); }
  catch { lostConnection(); return; }
  port = p; resumedAuthenticatedPort = state.authenticated;
  p.onMessage.addListener(msg => {
    if (port !== p) return;
    backoff = 500;
    handle(msg);
  });
  p.onDisconnect.addListener(() => {
    // Reading lastError here consumes the expected disconnect warning.
    void chrome.runtime.lastError;
    if (port !== p) return;
    port = null;
    if (!closing && document.visibilityState !== 'hidden') lostConnection();
  });
  send('check-client-id');
  if(!playerHold || forceState) send('get-state',forceState ? {force:true} : {});
  else stale(playerHold.message,playerHold.retryAt);
}
function lostConnection() {
  if (closing) return;
  clearTimeout(reconnectTimer);
  loseInterest();
  state.queueKey = null; state.savedKey = null;
  if (state.authenticated) stale(playerHold?.message || 'Connection interrupted. Reconnecting to the player…',playerHold?.retryAt);
  else { text('boot-message','Connection interrupted. Reconnecting…'); show('boot-retry', true); }
  reconnectTimer = setTimeout(connect, backoff);
  backoff = Math.min(8000, backoff * 2);
}
function releasePort() {
  clearTimeout(reconnectTimer);
  const old = port; port = null;
  if (old) { try { old.disconnect(); } catch {} }
}
function loseInterest() {
  state.queueRequest = state.deviceRequest = state.listRequest = state.itemsRequest = null;
  latestSavedRequest = null;
  cancelSearch();
  if (sheet.open) closeSheet();
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (!closing) connect();
  } else {
    releasePort(); loseInterest(); state.queueKey = null; state.savedKey = null;
    if (state.authenticated) stale(playerHold?.message || 'Waiting for a fresh playback update.',playerHold?.retryAt);
  }
});
window.addEventListener('pagehide', () => { closing = true; releasePort(); clearTimeout(state.searchTimer); });
window.addEventListener('pageshow', e => { if (e.persisted) { closing = false; connect(); } });

function screen(name) {
  state.screen = name;
  for (const key of ['loading','auth','player']) show(key + '-screen', key === name);
}
function resetAccountView(preserveHolds = false) {
  // Do not assume a new Port or grant belongs to the previous listener. Clear
  // old metadata, actionable IDs, and in-flight reads before waiting for a GET.
  state.verified=false; state.playback=null; state.queueKey=state.savedKey=null; state.currentSaved=null;
  state.expiresAt=null; stateRetryAt=0; queueNeedsRefresh=false; failedArt=null;
  if(!preserveHolds) { quotaHolds.clear(); playerHold=null; }
  manipulatingSeek=manipulatingVolume=false;
  loseInterest(); state.playlistOpener=null; renderPlayer(null); renderTimer();
  for(const id of ['playlists-list','playlist-items','device-dropdown']) $(id).replaceChildren();
  $('open-playlist').removeAttribute('href'); sourceLink($('sheet-source-link'),SPOTIFY);
  text('sheet-title',''); text('queue-note',''); show('queue-note',false); empty('queue-list','Waiting for playback…');
  text('state-message',''); show('state-notice',false); show('feedback',false); show('sheet-feedback',false);
  $('like-btn').disabled=true; $('like-btn').setAttribute('aria-pressed','false');
  $('auth-btn').disabled=false; text('auth-btn','Connect Spotify');
}
function showAuth() {
  const hadSession=state.authenticated;
  state.authenticated=false; resumedAuthenticatedPort=false; resetAccountView();
  if(hadSession) text('auth-error','');
  screen('auth');
}
function authSuccess() {
  // A new Port can be the same still-open popup reconnecting after worker
  // eviction. Preserve only request holds; never retain old media or actions.
  resetAccountView(resumedAuthenticatedPort); resumedAuthenticatedPort=false;
  state.authenticated=true; screen('player'); text('auth-error','');
  text('track-name','Checking playback…'); text('track-sub','');
  send('get-sleep');
}
function configured(value) {
  hasClient=!!value;
  show('auth-btn',hasClient && !editingClient);
  show('change-client-id',hasClient && !editingClient);
  show('setup-section',!hasClient || editingClient);
  show('cancel-client-id',hasClient && editingClient);
}
$('change-client-id').addEventListener('click',()=>{
  editingClient=true; configured(hasClient); text('auth-error',''); $('client-id-input').focus();
});
$('cancel-client-id').addEventListener('click',()=>{
  editingClient=false; $('client-id-input').value=''; text('auth-error',''); configured(hasClient); $('change-client-id').focus();
});
function saveClient(input, fromSettings) {
  const id = input.value.trim();
  if (!/^[a-f\d]{32}$/i.test(id)) {
    const message = 'Enter the 32-character Client ID from your Spotify app.';
    if (fromSettings) flash(message); else text('auth-error',message);
    input.focus(); return;
  }
  send('set-client-id',{clientId:id});
}
$('setup-section').addEventListener('submit', e => { e.preventDefault(); saveClient($('client-id-input'),false); });
$('settings-client').addEventListener('submit', e => { e.preventDefault(); saveClient($('s-client-id'),true); });
$('auth-btn').addEventListener('click', () => {
  if (send('authenticate')) { $('auth-btn').disabled = true; text('auth-btn','Connecting…'); text('auth-error',''); }
});
$('logout-btn').addEventListener('click', () => send('logout'));
function retryState() {
  if(stateRetryAt>Date.now() || (playerHold?.retryAt || 0)>Date.now()) return;
  if(port) send('get-state',{force:true}); else connect(true);
}
$('boot-retry').addEventListener('click',retryState);
$('state-retry').addEventListener('click',retryState);
async function copy(value, ok) {
  try { await navigator.clipboard.writeText(value); flash(ok); }
  catch { flash('Could not copy. Use the displayed link instead.'); }
}
for (const id of ['redirect-uri','s-redirect-uri']) {
  text(id, REDIRECT); $(id).addEventListener('click', () => copy(REDIRECT,'Redirect URI copied.'));
}

function openSheet(panel, heading, opener) {
  if (!sheet.open) { state.returnTo = opener || document.activeElement; sheet.showModal(); }
  state.panel = panel;
  for (const name of panels) show(name + '-panel', name === panel);
  const detail = panel === 'playlist';
  show('settings-back',!detail); show('playlist-back',detail); text('sheet-title',heading);
  show('sheet-source',['search','playlists','playlist'].includes(panel));
  sourceLink($('sheet-source-link'), detail ? spotifyLink(state.playlist) : panel === 'playlists' ? SPOTIFY+'collection/playlists' : SPOTIFY+'search');
  sheet.querySelector('.sheet-body').scrollTop = 0;
  $(panel === 'search' ? 'search-input' : detail ? 'playlist-back' : 'settings-back').focus();
}
function closeSheet() {
  cancelSearch(); state.panel = null; state.playlist = null; state.itemsRequest = state.listRequest = state.deviceRequest = null;
  show('sheet-feedback', false);
  if (sheet.open) sheet.close();
  if (state.returnTo?.isConnected && !state.returnTo.hidden) state.returnTo.focus();
  state.returnTo = null;
}
function backToLists() {
  state.itemsRequest = null; state.playlist = null;
  openSheet('playlists','Playlists');
  if (state.playlistOpener?.isConnected) state.playlistOpener.focus();
}
$('settings-back').addEventListener('click', closeSheet);
$('playlist-back').addEventListener('click', backToLists);
function goBack(e) { e.preventDefault(); state.panel==='playlist' ? backToLists() : closeSheet(); }
sheet.addEventListener('cancel',goBack);
sheet.addEventListener('keydown',e=>{if(e.key==='Escape') goBack(e);});

function applyTheme(value) {
  const theme = themeButtons.some(button => button.dataset.themeValue === value) ? value : 'default';
  document.documentElement.dataset.theme = theme;
  for (const button of themeButtons) button.setAttribute('aria-pressed', String(button.dataset.themeValue === theme));
}
let themePicked = false;
chrome.storage.local.get('theme', prefs => {
  // The startup snapshot can arrive after the user has already picked a theme.
  if (!themePicked) applyTheme(prefs?.theme);
});
for (const button of themeButtons) button.addEventListener('click', () => {
  themePicked = true;
  applyTheme(button.dataset.themeValue);
  chrome.storage.local.set({theme:button.dataset.themeValue});
});
text('s-about-ver','v'+chrome.runtime.getManifest().version);
async function openDashboard() {
  try {
    await chrome.tabs.create({url:chrome.runtime.getURL('dashboard/dashboard.html')});
  } catch {
    flash('Could not open the dashboard.');
  }
}
$('dashboard-btn').addEventListener('click', openDashboard);
$('dashboard-auth-btn').addEventListener('click', openDashboard);
$('settings-btn').addEventListener('click', () => {
  openSheet('settings','Settings',$('settings-btn'));
  chrome.commands.getAll(commands => {
    const list=$('shortcuts-list'); list.replaceChildren();
    for(const cmd of commands.filter(c=>c.name !== '_execute_action')) {
      const row=element('p'); row.append(element('span','',cmd.description || cmd.name),element('kbd','',cmd.shortcut || 'Not set')); list.append(row);
    }
  });
});
$('s-configure-shortcuts').addEventListener('click', () => chrome.tabs.create({url:'chrome://extensions/shortcuts'}));
$('s-check-update').addEventListener('click', () => {
  if (send('check-for-updates')) { $('s-check-update').disabled=true; text('update-status','Checking GitHub…'); }
});
function updateResult(info) {
  $('s-check-update').disabled=false;
  if (!info || info.error) { text('update-status','Could not check for an update.'); return; }
  if (!info.available) { text('update-status','No newer release found.'); return; }
  const link=element('a','', 'See v'+info.remoteVersion+' on GitHub');
  link.href='https://github.com/hett-patell/ShardTune/releases'; link.target='_blank'; link.rel='noopener noreferrer';
  $('update-status').replaceChildren(link);
}

function requestQueue(force = false, explicit = false) {
  if(quotaHolds.has('queue') && !explicit) {
    state.queueRequest=null; empty('queue-list','Queue updates paused. Use Refresh queue to try again.'); show('queue-note',false); return;
  }
  const requestId = ++ticket; state.queueRequest=requestId;
  empty('queue-list','Loading queue…'); show('queue-note',false);
  send('get-queue',{requestId, force});
}
function requestSaved(id, force = false) {
  state.currentSaved=null;
  if(id && quotaHolds.has('saved') && !force) {
    latestSavedRequest=null; $('like-btn').disabled=false; $('like-btn').setAttribute('aria-pressed','false');
    changeIcon('like-btn','refresh','Retry saved status'); return;
  }
  latestSavedRequest = ++ticket;
  label($('like-btn'),'Checking saved status'); icon($('like-btn'),'plus'); $('like-btn').disabled=true;
  $('like-btn').setAttribute('aria-pressed','false');
  if (id) send('check-saved',{trackId:id,requestId:latestSavedRequest,force});
}
function changeIcon(id, graphic, name) { const el=$(id); icon(el,graphic); label(el,name); }
function disableControls() {
  const s=state.playback, device=s?.device, item=s?.item, d=s?.actions?.disallows || {};
  const blocked = !state.verified || !s || !device || device.is_restricted === true;
  $('play-btn').disabled = blocked || (s.is_playing ? !!d.pausing : !!d.resuming);
  $('prev-btn').disabled = blocked || !item || !!d.skipping_prev;
  $('next-btn').disabled = blocked || !item || !!d.skipping_next;
  $('shuffle-btn').disabled = blocked || !!d.toggling_shuffle;
  const nextMode = repeatNext();
  $('repeat-btn').disabled = blocked || (nextMode==='track' || s?.repeat_state==='track' ? !!d.toggling_repeat_track : !!d.toggling_repeat_context);
  $('progress-track').disabled = blocked || !number(item?.duration_ms) || item.duration_ms<=0 || !!d.seeking;
  $('vol-track').disabled = blocked || device.supports_volume === false || !number(device?.volume_percent);
  $('back-fifteen').disabled=$('forward-fifteen').disabled=$('progress-track').disabled || !number(s?.progress_ms);
}
function repeatNext() {
  const modes=['off','context','track'];
  return modes[(modes.indexOf(state.playback?.repeat_state || 'off')+1)%3];
}
function percentage(el, ratio) { el.style.setProperty('--fill', (Math.max(0,Math.min(1,ratio||0))*100)+'%'); }
function elapsed() {
  const s=state.playback;
  if (!number(s?.progress_ms)) return 0;
  return Math.min(s?.item?.duration_ms || 0, state.progressBase + (s?.is_playing && state.verified ? Math.max(0,performance.now()-state.observedAt) : 0));
}
function drawProgress() {
  if (manipulatingSeek) return;
  const duration=state.playback?.item?.duration_ms, el=$('progress-track');
  const value=elapsed(); el.max=duration||1; el.value=value;
  percentage(el,duration>0 ? value/duration : 0);
  text('time-current',number(duration) && number(state.playback?.progress_ms) ? fmt(value) : '–:––');
  text('time-total',number(duration) ? fmt(duration) : '–:––');
  el.setAttribute('aria-valuetext',duration>0 ? fmt(value)+' of '+fmt(duration) : 'Unavailable');
}
function renderPlayer(s) {
  const item=s?.item, device=s?.device, isPlaying=!!s?.is_playing;
  const href=spotifyLink(item), art=safeImage((item?.album?.images || item?.images || item?.show?.images || [])[0]?.url);
  const type=s?.currently_playing_type;
  text('playback-status', item ? (isPlaying ? 'Now playing' : 'Paused') : type==='ad' ? 'Advertisement' : 'Playback');
  $('playback-status').dataset.playing=String(!!item && isPlaying);
  text('track-name',item?.name || (type==='ad' ? 'Ad playing' : 'Nothing playing'));
  text('track-sub',artistLine(item) || (!item ? (device ? 'Start or resume playback in Spotify.' : 'Open Spotify on a device, then choose it below.') : ''));
  text('album-name',item?.album?.name || '');
  sourceLink($('spotify-link'),href); label($('spotify-link'),item && href ? 'Open '+(item.name||'item')+' on Spotify' : 'Open Spotify');
  sourceLink($('art-link'),href);
  const img=$('album-art');
  if (art && art!==failedArt) {
    if (img.getAttribute('src') !== art) { img.src=art; }
    img.hidden=false; show('art-link',true); show('art-placeholder',false);
  } else { img.removeAttribute('src'); img.hidden=true; show('art-link',false); show('art-placeholder',true); }
  const saveable = !!item?.id && (item.type === 'track' || item.uri?.startsWith('spotify:track:')) && !item.is_local;
  show('like-btn',saveable); show('copy-btn',!!href);
  const spoken=['episode','chapter'].includes(item?.type) || /^spotify:(episode|chapter):/.test(item?.uri || '');
  show('spoken-controls',spoken);
  const key=saveable ? item.id : null;
  if (key !== state.savedKey) { state.savedKey=key; requestSaved(key); }
  const volume = device?.volume_percent, volumeKnown=number(volume) && device.supports_volume!==false;
  if (!manipulatingVolume) {
    $('vol-track').value=volumeKnown?volume:0; percentage($('vol-track'),volumeKnown?volume/100:0);
    text('vol-pct',volumeKnown?volume+'%':'–');
  }
  const volumeLabel = volumeKnown ? 'Volume' : 'Volume unavailable on this device';
  label($('vol-track'),volumeLabel);
  text('device-label',device?.name || 'Choose device');
  label($('device-trigger'),device?.name ? 'Choose device. Current: '+device.name : 'Choose device');
  changeIcon('play-btn',isPlaying ? 'pause' : 'play',isPlaying ? 'Pause' : 'Play');
  $('shuffle-btn').setAttribute('aria-pressed',String(!!s?.shuffle_state));
  const repeat=s?.repeat_state || 'off'; $('repeat-btn').dataset.mode=repeat;
  $('repeat-btn').setAttribute('aria-pressed',String(repeat!=='off')); label($('repeat-btn'),'Repeat: '+repeat);
  disableControls(); drawProgress();
}
$('album-art').addEventListener('error',()=>{ failedArt=$('album-art').getAttribute('src'); show('art-link',false); show('art-placeholder',true); });
function acceptState(s) {
  state.verified=true; stateRetryAt=0; playerHold=null; state.playback=s || null;
  state.progressBase=Math.max(0,s?.progress_ms || 0); state.observedAt=performance.now();
  renderPlayer(s); show('state-notice',false); $('state-retry').disabled=false;
  const item=s?.item, key=item ? JSON.stringify([item.uri || item.id || item.name,s?.device?.id || null,!!s?.shuffle_state]) : null;
  if (key !== state.queueKey || queueNeedsRefresh) {
    queueNeedsRefresh=false; state.queueKey=key;
    if (key !== null) requestQueue(); else state.queueRequest=null;
  }
  if (!item) { empty('queue-list','No playback to show a queue for.'); show('queue-note',false); }
}
function stale(reason, retryAt = 0) {
  if (state.verified) state.progressBase=elapsed();
  state.verified=false; stateRetryAt=retryAt||0;
  $('playback-status').dataset.playing='false';
  text('playback-status',state.playback?.item ? 'Last known playback' : 'Playback unavailable');
  if (!state.playback?.item) { text('track-name','Playback unavailable'); text('track-sub',''); }
  text('state-message',reason); show('state-notice',true); $('state-retry').disabled=stateRetryAt>Date.now();
  disableControls(); drawProgress();
  queueNeedsRefresh=true;
  if (!state.queueKey) empty('queue-list','Queue not loaded.');
  else { text('queue-note','Last confirmed queue. Playback could not be refreshed.'); show('queue-note',true); }
}
$('play-btn').addEventListener('click',()=>send(state.playback?.is_playing?'pause':'play'));
for(const [id,delta] of [['back-fifteen',-15000],['forward-fifteen',15000]]) {
  $(id).addEventListener('click',()=>{
    const duration=state.playback?.item?.duration_ms;
    if(number(duration)) send('seek',{positionMs:Math.round(Math.max(0,Math.min(duration,elapsed()+delta)))});
  });
}
$('prev-btn').addEventListener('click',()=>send('previous'));
$('next-btn').addEventListener('click',()=>send('next'));
$('shuffle-btn').addEventListener('click',()=>send('shuffle',{state:!state.playback?.shuffle_state}));
$('repeat-btn').addEventListener('click',()=>send('repeat',{mode:repeatNext()}));
$('progress-track').addEventListener('input',e=>{
  manipulatingSeek=true; const val=Number(e.target.value); text('time-current',fmt(val));
  percentage(e.target,val/Number(e.target.max)); e.target.setAttribute('aria-valuetext',fmt(val));
});
$('progress-track').addEventListener('change',e=>{
  manipulatingSeek=false; send('seek',{positionMs:Number(e.target.value)});
});
$('progress-track').addEventListener('blur',()=>{manipulatingSeek=false;});
$('vol-track').addEventListener('input',e=>{
  manipulatingVolume=true; const v=Number(e.target.value); text('vol-pct',v+'%'); percentage(e.target,v/100);
});
$('vol-track').addEventListener('change',e=>{manipulatingVolume=false; send('volume',{percent:Number(e.target.value)});});
$('vol-track').addEventListener('blur',()=>{manipulatingVolume=false;});
$('copy-btn').addEventListener('click',()=>{const url=spotifyLink(state.playback?.item); if(url) copy(url,'Spotify link copied.');});
$('like-btn').addEventListener('click',()=>{
  if(!state.savedKey) return;
  if(typeof state.currentSaved !== 'boolean') { requestSaved(state.savedKey,true); return; }
  latestSavedRequest=++ticket;
  if(send('toggle-save',{trackId:state.savedKey,saved:state.currentSaved,requestId:latestSavedRequest})) $('like-btn').disabled=true;
});

// Lists show Spotify's supplied order. Playback controls are separate buttons;
// item names stay genuine links and metadata never becomes executable markup.
function itemRow(item, {index, subtitle, onPlay, onQueue, onBrowse} = {}) {
  const name=item.name || 'Unavailable item', href=spotifyLink(item), row=element('div','row');
  if(index!=null) row.append(element('span','row-num',String(index+1).padStart(2,'0')));
  const main=element('div','row-main'), title=element(href?'a':'span','row-name',name);
  title.title=name; if(href) sourceLink(title,href);
  main.append(title);
  const sub=subtitle ?? artistLine(item);
  if(sub) { const byline=element('span','row-sub',sub); byline.title=sub; main.append(byline); }
  if(item.explicit) { const explicit=element('span','row-time',' E'); explicit.title='Explicit'; explicit.setAttribute('aria-label','Explicit'); main.append(explicit); }
  row.append(main);
  if(number(item.duration_ms) && !onQueue) row.append(element('span','row-time',fmt(item.duration_ms)));
  function action(actionName, glyph, run) {
    const btn=element('button','icon-btn'); btn.type='button'; label(btn,actionName+' '+name);
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.classList.add('icon'); svg.setAttribute('aria-hidden','true');
    const path=document.createElementNS('http://www.w3.org/2000/svg','use');
    path.setAttribute('href','ui.svg#'+glyph); svg.append(path); btn.append(svg);
    btn.addEventListener('click',()=>run(btn)); row.append(btn);
  }
  if(onPlay) action('Play','play',onPlay);
  if(onQueue && safePlay(item)) action('Queue','plus',onQueue);
  if(onBrowse) action('Browse','list',onBrowse);
  return row;
}
// Spotify accepts only track URIs in a standalone play list. Episodes keep
// their source link, or can start at their offset inside a known playlist.
function playAction(item, contextUri) {
  if(!safePlay(item)) return null;
  let fields;
  if(contextUri && /^spotify:playlist:[a-zA-Z0-9]+$/.test(contextUri) && /^spotify:(track|episode):/.test(item.uri)) {
    fields = {contextUri, offset:{uri:item.uri}};
  } else if(!contextUri && item.uri.startsWith('spotify:track:')) {
    fields = {uris:[item.uri]};
  } else if(!contextUri && item.uri.startsWith('spotify:artist:')) {
    fields = {contextUri:item.uri};
  } else return null;
  return () => { if(send('play',fields) && sheet.open) closeSheet(); };
}
function renderQueue(data) {
  const queue=data?.queue;
  if(!Array.isArray(queue)) { empty('queue-list','Queue unavailable. Use Refresh queue to try again.'); return; }
  const list=$('queue-list'); list.replaceChildren();
  if(!queue.length) { empty('queue-list','Your queue is empty.'); show('queue-note',false); return; }
  queue.slice(0,3).forEach((item,index)=>{
    if(item) list.append(itemRow(item,{index,onPlay:playAction(item)}));
    else list.append(element('p','empty','Unavailable queue item'));
  });
  const note=!state.verified ? 'Last confirmed queue. Playback could not be refreshed.' : state.playback?.shuffle_state ? 'Shuffle is on. The order shown by Spotify may change.' : '';
  text('queue-note',note); show('queue-note',!!note);
}
$('queue-refresh').addEventListener('click',()=>requestQueue(true,true));

function searchHint() { empty('search-results','Enter at least two characters to find a track or artist.'); }
function cancelSearch() {
  clearTimeout(state.searchTimer); ++state.searchSeq; $('search-input').value='';
  $('search-results').replaceChildren();
}
$('search-btn').addEventListener('click',()=>{
  cancelSearch(); searchHint(); openSheet('search','Search',$('search-btn'));
});
$('search-input').addEventListener('input',()=>{
  clearTimeout(state.searchTimer);
  // Increment on *input*, not when the debounce expires. Old responses are
  // obsolete during the debounce too, and even when the new input is empty.
  const seq=++state.searchSeq, query=$('search-input').value.trim();
  if(query.length<2) { searchHint(); sourceLink($('sheet-source-link'),SPOTIFY+'search'); return; }
  sourceLink($('sheet-source-link'),SPOTIFY+'search/'+encodeURIComponent(query));
  empty('search-results','Searching…');
  state.searchTimer=setTimeout(()=>{
    if(state.panel==='search' && seq===state.searchSeq) send('search',{query,types:['track','artist'],limit:5,seq});
  },260);
});
function renderSearch(data) {
  const tracks=data?.tracks?.items, artists=data?.artists?.items, list=$('search-results');
  if(!Array.isArray(tracks) && !Array.isArray(artists)) { empty('search-results','Search results are unavailable.'); return; }
  list.replaceChildren();
  for(const item of (tracks||[]).filter(Boolean).slice(0,5)) list.append(itemRow(item,{
    onPlay:playAction(item), onQueue:()=>send('add-to-queue',{uri:item.uri})
  }));
  for(const item of (artists||[]).filter(Boolean).slice(0,5)) list.append(itemRow(item,{subtitle:'Artist',onPlay:playAction(item)}));
  if(!list.childElementCount) empty('search-results','No matching tracks or artists.');
}

$('device-trigger').addEventListener('click',()=>{
  openSheet('devices','Choose a device',$('device-trigger')); empty('device-dropdown','Looking for devices…');
  state.deviceRequest=++ticket; send('get-devices',{requestId:state.deviceRequest,force:true});
});
function renderDevices(data) {
  if(!Array.isArray(data?.devices)) { empty('device-dropdown','Available devices could not be loaded.'); return; }
  const list=$('device-dropdown'); list.replaceChildren();
  for(const device of data.devices.filter(Boolean)) {
    const row=element('div','row'), button=element('button','device'), info=element('div','row-main');
    const name=element('span','row-name',device.name||'Unnamed device'); info.append(name);
    const suffix=device.is_restricted || !device.id ? 'Unavailable for control' : device.is_active ? 'Current device' : 'Switch here';
    info.append(element('span','row-sub',[device.type,suffix].filter(Boolean).join(' · ')));
    button.append(info); button.disabled=!!device.is_restricted || !device.id || !!device.is_active || !!state.playback?.actions?.disallows?.transferring_playback;
    button.addEventListener('click',()=>{if(send('transfer',{deviceId:device.id})) closeSheet();});
    row.append(button); list.append(row);
  }
  if(!list.childElementCount) empty('device-dropdown','No devices found. Open Spotify on the device, then try again.');
}

$('playlists-btn').addEventListener('click',()=>{
  openSheet('playlists','Playlists',$('playlists-btn')); empty('playlists-list','Loading playlists…');
  state.listRequest=++ticket; send('get-playlists',{requestId:state.listRequest,limit:20});
});
function renderPlaylists(data) {
  if(!Array.isArray(data?.items)) { empty('playlists-list','Your playlists could not be loaded.'); return; }
  const list=$('playlists-list'); list.replaceChildren();
  data.items.filter(Boolean).slice(0,20).forEach(p=>{
    const id=p.id || (/^spotify:playlist:([a-zA-Z0-9]+)$/.exec(p.uri||'')||[])[1];
    list.append(itemRow(p,{subtitle:p.owner?.display_name || 'Playlist',
      onBrowse:id ? opener => openPlaylist({...p,id},opener) : null}));
  });
  if(!list.childElementCount) empty('playlists-list',data.items.length ? 'Playlist entries are unavailable.' : 'No playlists found.');
}
function openPlaylist(p, opener) {
  state.playlist=p; state.playlistOpener=opener;
  openSheet('playlist',p.name||'Playlist'); empty('playlist-items','Loading playlist items…');
  $('playlist-play').disabled=!safePlay(p);
  sourceLink($('open-playlist'),spotifyLink(p));
  state.itemsRequest=++ticket;
  // A followed playlist can be readable. Let the actual result, not the
  // account's ownership or a missing owner field, decide what to display.
  send('get-playlist-tracks',{requestId:state.itemsRequest,playlistId:p.id,contextUri:p.uri,limit:20});
}
$('playlist-play').addEventListener('click',()=>{
  const p=state.playlist;
  if(p && safePlay(p) && send('play-playlist',{contextUri:p.uri})) closeSheet();
});
function renderItems(msg) {
  const data=msg.data, p=state.playlist;
  if(!p || state.panel!=='playlist' || data?.playlistId!==p.id || (msg.requestId ?? data?.requestId)!==state.itemsRequest) return;
  if(msg.error || data.error || !Array.isArray(data.items?.items)) {
    empty('playlist-items',errorText(msg,'Playlist items')+' You can still try Play all.'); return;
  }
  const entries=data.items.items, list=$('playlist-items'); list.replaceChildren();
  if(!entries.length) { empty('playlist-items',data.items.total>0?'Playlist items are unavailable.':'This playlist is empty.'); return; }
  entries.slice(0,20).forEach((entry,index)=>{
    const item=entry?.item ?? entry?.track;
    list.append(item ? itemRow(item,{index,onPlay:playAction(item,p.uri)}) : element('p','empty','Unavailable playlist item'));
  });
}

function renderTimer() {
  const remaining=number(state.expiresAt)?Math.max(0,Math.ceil((state.expiresAt-Date.now())/60000)):0;
  text('sleep-countdown',remaining ? remaining+'m' : '');
  text('sleep-status',remaining?'Timer active · '+remaining+' min remaining.':'No active timer.');
  $('cancel-sleep').disabled=!remaining;
}
$('sleep-btn').addEventListener('click',()=>{openSheet('sleep','Sleep timer',$('sleep-btn'));renderTimer();});
function setSleep(minutes) {
  if(Number.isInteger(minutes) && minutes>=0 && minutes<=480 && send('set-sleep',{minutes})) closeSheet();
}
for (const btn of document.querySelectorAll('[data-minutes]')) btn.addEventListener('click',()=>setSleep(Number(btn.dataset.minutes)));
$('sleep-custom').addEventListener('submit',e=>{e.preventDefault(); if($('sleep-custom-input').validity.valid) setSleep(Number($('sleep-custom-input').value));});

function handleError(msg) {
  const id=msg.requestId;
  // A shared Retry-After may be inherited from another request. Only the
  // originating resource gets an automatic-read hold, not the action that
  // happened to encounter the cooldown (and never unrelated playback).
  if(state.authenticated && msg.reason==='QUOTA_EXCEEDED' &&
     ((msg.action==='get-queue' && id===state.queueRequest) ||
      (msg.action==='check-saved' && id===latestSavedRequest)) &&
     ['queue','saved'].includes(msg.quotaFeature)) quotaHolds.add(msg.quotaFeature);
  switch(msg.action) {
    case 'get-state': {
      const reason=errorText(msg,'Playback');
      if(msg.automaticPaused) playerHold={message:reason,retryAt:msg.retryAt || 0};
      else playerHold=null;
      if(state.authenticated) stale(reason,msg.retryAt); else {text('boot-message',reason);show('boot-retry',true);}
      return;
    }
    case 'get-queue':
      if(id===state.queueRequest) { empty('queue-list',errorText(msg,'Queue')); show('queue-note',false); }
      return;
    case 'get-devices':
      if(state.panel==='devices' && id===state.deviceRequest) empty('device-dropdown',errorText(msg,'Device list')); return;
    case 'get-playlists':
      if(state.panel==='playlists' && id===state.listRequest) empty('playlists-list',errorText(msg,'Playlists')); return;
    case 'search':
      if(state.panel==='search' && msg.seq===state.searchSeq) empty('search-results',errorText(msg,'Search')); return;
    case 'get-playlist-tracks':
      if(state.panel==='playlist' && id===state.itemsRequest) empty('playlist-items',errorText(msg,'Playlist items')); return;
    case 'check-saved':
    case 'toggle-save':
      if(id!==latestSavedRequest) return;
      // A timed-out write is ambiguous too: let the next click re-read, not
      // repeat a mutation against a guessed library state.
      state.currentSaved=null; $('like-btn').disabled=false;
      $('like-btn').setAttribute('aria-pressed','false'); changeIcon('like-btn','refresh','Retry saved status');
      if(msg.action==='check-saved') {
        if(msg.status===403) $('like-btn').title='Retry saved status. '+errorText(msg,'Saved status');
        return;
      }
      break;
    case 'check-for-updates': updateResult({error:true}); return;
    case 'set-client-id':
    case 'authenticate':
      if(state.screen==='auth') { $('auth-btn').disabled=false; text('auth-btn','Connect Spotify'); text('auth-error',errorText(msg,'Connection')); return; }
      break;
  }
  flash(errorText(msg,'This action'));
}
function handle(msg) {
  switch(msg?.type) {
    case 'auth-required': showAuth(); break;
    case 'auth-success': authSuccess(); break;
    case 'auth-error':
      $('auth-btn').disabled=false; text('auth-btn','Connect Spotify'); text('auth-error',errorText(msg,'Connection')); break;
    case 'client-id-status': configured(msg.data); break;
    case 'client-id-saved':
      editingClient=false; configured(true); text('auth-error',''); $('client-id-input').value=''; $('s-client-id').value=''; flash('Client ID saved.'); break;
    case 'state':
      if(state.authenticated) acceptState(msg.data);
      break;
    case 'queue':
      if(state.authenticated && state.queueRequest!=null && msg.requestId===state.queueRequest) {
        if(Array.isArray(msg.data?.queue)) quotaHolds.delete('queue');
        renderQueue(msg.data);
      } break;
    case 'devices':
      if(state.panel==='devices' && msg.requestId===state.deviceRequest) renderDevices(msg.data); break;
    case 'playlists':
      if(state.panel==='playlists' && msg.requestId===state.listRequest) {
        if(msg.error || !msg.data) empty('playlists-list',errorText(msg,'Playlists'));
        else renderPlaylists(msg.data);
      } break;
    case 'playlist-tracks': renderItems(msg); break;
    case 'search-results':
      if(state.panel==='search' && msg.seq===state.searchSeq) renderSearch(msg.data); break;
    case 'queue-added': flash('Added to queue.'); if(state.queueKey) requestQueue(true); break;
    case 'saved-status': {
      if(msg.data?.trackId!==state.savedKey || typeof msg.data?.saved!=='boolean' ||
        (msg.requestId!=null && msg.requestId!==latestSavedRequest)) return;
      quotaHolds.delete('saved'); state.currentSaved=msg.data.saved; const saved=msg.data.saved;
      $('like-btn').disabled=false; $('like-btn').setAttribute('aria-pressed',String(saved));
      changeIcon('like-btn',saved?'check':'plus',saved?'Remove from Liked Songs':'Add to Liked Songs');
      if(msg.data.toggled) flash(saved?'Added to Liked Songs.':'Removed from Liked Songs.');
      break;
    }
    case 'sleep-set': case 'sleep-status':
      state.expiresAt=msg.data?.expiresAt || null; renderTimer(); if(msg.type==='sleep-set') flash('Sleep timer set.'); break;
    case 'sleep-cleared': case 'sleep-fired':
      state.expiresAt=null; renderTimer(); if(msg.type==='sleep-fired') flash('Sleep timer paused playback.'); break;
    case 'update-info': updateResult(msg.data); break;
    case 'error': handleError(msg); break;
  }
}
// Only interpolate confirmed snapshots; this clock never makes a Web API call.
setInterval(()=>{
  if(state.verified && state.playback?.is_playing) drawProgress();
  if(state.expiresAt) renderTimer();
  if(stateRetryAt && Date.now()>=stateRetryAt) { stateRetryAt=0; $('state-retry').disabled=false; }
},1000);
connect();
