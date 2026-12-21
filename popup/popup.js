import { esc, safeImg, fmt } from '../utils/dom.js';
import { parsePlaylistLink, playlistPageView, PLAYLIST_PAGE_SIZE } from '../utils/playlist-link.js';
import { initTheme } from '../utils/theme.js';
import { artistBrowseAction, bindArtistBrowser } from './artist-releases.js';
import { podcastResultsHTML } from './podcast-search.js';

initTheme();

let port = null;
let reconnectDelay = 1000;
const MAX_RECONNECT_DELAY = 30000;

function connectPort() {
  const connection = chrome.runtime.connect({ name: 'popup' });
  port = connection;

  connection.onDisconnect.addListener(() => handleDisconnect(connection));
  connection.onMessage.addListener(msg => {
    if (port !== connection) return;
    // A delivered message means the connection is healthy — reset the backoff
    // here, NOT on connect (which fires even when the worker is unreachable).
    reconnectDelay = 1000;
    handleMessage(msg);
  });
  send({ action: 'check-client-id' });
}

function handleDisconnect(connection) {
  if (port !== connection) return;
  port = null;
  if (activePanel === 'artist-releases') {
    // The next connection might have a different Spotify session. Discard
    // returned catalog data, but keep the text the user entered.
    artistBrowser.close();
    artistOpener = null;
    podcastResults.replaceChildren();
    openSheet('search', 'Search', undefined, searchInput);
  }
  if (activePanel === 'playlist' && selectedPlaylist?.loading) showPlaylistReadError('Connection lost. Try again when ShardTune reconnects.');
  sessionReady = false;
  if (activePanel === 'search') searchDisconnected();
  resetPlayerDataRequests();
  resetControls();
  setSleepExpiry(null);
  setPollingStatus();
  resetClearDataButton();
  setTimeout(connectPort, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY);
}

function send(msg) {
  const connection = port;
  if (!connection) return false;
  try {
    connection.postMessage(msg);
    return true;
  } catch (e) {
    console.error('[ShardTune Popup] Send failed:', e);
    handleDisconnect(connection);
    connection.disconnect();
    return false;
  }
}

const $ = id => document.getElementById(id);

const els = {
  authScreen: $('auth-screen'),
  playerScreen: $('player-screen'),
  authBtn: $('auth-btn'),
  authBtnLabel: $('auth-btn-label'),
  authError: $('auth-error'),
  setupSection: $('setup-section'),
  clientIdInput: $('client-id-input'),
  changeClientIdBtn: $('change-client-id-btn'),
  redirectUri: $('redirect-uri'),
  greetingLabel: $('greeting-label'),
  greetingNameLg: $('greeting-name-lg'),
  settingsBtn: $('settings-btn'),
  settingsAuthBtn: $('settings-auth-btn'),
  albumArt: $('album-art'),
  artLink: $('art-link'),
  artPlaceholder: $('art-placeholder'),
  trackName: $('track-name'),
  trackSub: $('track-sub'),
  albumName: $('album-name'),
  playbackStatus: $('playback-status'),
  deviceLabel: $('device-label'),
  likeBtn: $('like-btn'),
  copyBtn: $('copy-btn'),
  waveform: $('waveform'),
  progressTrack: $('progress-track'),
  timeCurrent: $('time-current'),
  timeTotal: $('time-total'),
  playBtn: $('play-btn'),
  iconPlay: $('icon-play'),
  iconPause: $('icon-pause'),
  prevBtn: $('prev-btn'),
  nextBtn: $('next-btn'),
  shuffleBtn: $('shuffle-btn'),
  repeatBtn: $('repeat-btn'),
  volTrack: $('vol-track'),
  volPct: $('vol-pct'),
  queueList: $('queue-list'),
  queueNote: $('queue-note'),
  playlistsList: $('playlists-list'),
  playlistPlay: $('playlist-play'),
  playlistItems: $('playlist-items'),
  statMin: $('stat-min'),
  statSkips: $('stat-skips'),
  statArtists: $('stat-artists'),
  statStreak: $('stat-streak'),
  sleepBtn: $('sleep-btn'),
  sleepDropdown: $('sleep-dropdown'),
  sleepBadge: $('sleep-badge'),
  sleepCountdown: $('sleep-countdown'),
  sleepStatus: $('sleep-status'),
  dashboardBtn: $('dashboard-btn'),
  dashboardAuthBtn: $('dashboard-auth-btn'),
  logoutBtn: $('logout-btn'),
  deviceTrigger: $('device-trigger'),
  deviceDropdown: $('device-dropdown'),
  settingsBack: $('settings-back'),
  sheet: $('sheet'),
  sheetTitle: $('sheet-title'),
  sClientId: $('s-client-id'),
  sRedirectUri: $('s-redirect-uri'),
  sClearData: $('s-clear-data'),
  notifLiked: $('notif-liked'),
  notifFocus: $('notif-focus'),
  shortcutsList: $('shortcuts-list'),
  sConfigureShortcuts: $('s-configure-shortcuts'),
  sCheckUpdate: $('s-check-update'),
  updateStatus: $('update-status'),
  sAboutVer: $('s-about-ver'),
  toast: $('toast'),
  sheetToast: $('sheet-toast'),
};

let currentState = null;
let currentTrackUri = null;
let currentTrackId = null;
let isTrackSaved = false;
let sleepInterval = null;
let sleepExpiresAt = null;
let authenticated = null;
let sessionReady = false;
let pollingPaused = false;
let userName = null;
let lastDeviceId = null;
let availableDeviceList = [];
let progressTimer = null;
let seeking = false;
let changingVolume = false;
let shuffleState = false;
let repeatState = 'off';
let confirmedShuffle = false;
let confirmedRepeat = 'off';
let controlSeq = 0;
const pendingControls = new Map();

const sheetBody = els.sheet.querySelector('.sheet-body');
const panels = sheetBody.querySelectorAll('[data-panel]');
const connectedSettings = sheetBody.querySelectorAll('[data-connected-only]');
let activePanel = null;
let sheetOpener = null;
let selectedPlaylist = null;
let playlistOpener = null;
let artistOpener = null;
const artistBrowser = bindArtistBrowser({
  send, list: $('artist-releases-list'), more: $('artist-releases-more'),
  status: $('artist-releases-status'), link: $('artist-releases-link'),
  continuation: $('artist-releases-continue'),
});

// --- Greeting ---

function getGreeting() {
  const h = new Date().getHours();
  if (h < 5) return 'Good Night';
  if (h < 12) return 'Good Morning';
  if (h < 17) return 'Good Afternoon';
  if (h < 21) return 'Good Evening';
  return 'Good Night';
}

function updateGreeting() {
  const greeting = getGreeting();
  if (userName) {
    els.greetingLabel.textContent = greeting;
    els.greetingNameLg.textContent = userName.split(' ')[0];
  } else {
    els.greetingLabel.textContent = '';
    els.greetingNameLg.textContent = greeting;
  }
}

// Decide the initial screen from the stored session so the popup doesn't flash
// "Connect Spotify" on a cold service worker. A stored token (or refresh token)
// means we're logged in — show the player right away; if the token turns out to
// be dead, the background's auth-required will bounce us back to the auth screen.
chrome.storage.local.get(['access_token', 'refresh_token'], r => {
  if ((r.access_token || r.refresh_token) && authenticated === null) {
    authenticated = true;
    showPlayer();
  }
});

// --- Setup ---

const REDIRECT_URI = 'http://127.0.0.1:43827/spotify/callback';
for (const button of [els.redirectUri, els.sRedirectUri]) {
  button.textContent = REDIRECT_URI;
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(REDIRECT_URI);
      showToast('Redirect URI copied');
    } catch {
      showToast('Could not copy the redirect URI');
    }
  });
}

els.sAboutVer.textContent = `v${chrome.runtime.getManifest().version}`;
const resumePolling = $('resume-polling');
const pollingStatus = $('polling-status');

resumePolling.addEventListener('click', () => {
  if (!send({ action: 'resume-polling' })) showToast('Could not contact ShardTune. Try again.');
});

function setPollingStatus(message = '') {
  pollingPaused = Boolean(message);
  pollingStatus.textContent = message;
  resumePolling.hidden = !pollingPaused;
  if (pollingPaused) resetPlayerDataRequests();
}

chrome.storage.local.get('client_id', r => {
  if (r.client_id && !els.clientIdInput.value) els.clientIdInput.value = r.client_id;
});

els.setupSection.addEventListener('submit', e => {
  e.preventDefault();
  const id = els.clientIdInput.value.trim();
  if (!id || id.length < 10) {
    els.authError.textContent = 'Invalid Client ID';
    els.authError.classList.remove('hidden');
    return;
  }
  els.authError.classList.add('hidden');
  send({ action: 'set-client-id', clientId: id });
});

function showSetupEditor() {
  els.setupSection.classList.remove('hidden');
  els.authBtn.classList.add('hidden');
  els.changeClientIdBtn.classList.add('hidden');
}

function showSetupDone() {
  const focusedSetup = els.setupSection.contains(document.activeElement);
  els.setupSection.classList.add('hidden');
  els.authBtn.classList.remove('hidden');
  els.changeClientIdBtn.classList.remove('hidden');
  if (focusedSetup) els.authBtn.focus();
}

els.changeClientIdBtn.addEventListener('click', () => {
  chrome.storage.local.get('client_id', r => {
    els.clientIdInput.value = r.client_id || '';
  });
  els.authError.classList.add('hidden');
  showSetupEditor();
  els.clientIdInput.focus();
});

// --- Trays ---

function openSheet(panel, title, opener, focus = els.settingsBack) {
  const back = panel === 'artist-releases' ? 'Back to search'
    : panel === 'playlist' ? 'Back to playlists'
    : opener === els.settingsAuthBtn ? 'Back to welcome' : 'Back to player';
  setButtonLabel(els.settingsBack, back);
  for (const section of panels) section.hidden = section.dataset.panel !== panel;
  els.sheetTitle.textContent = title;
  sheetBody.scrollTop = 0;
  activePanel = panel;
  if (!els.sheet.open) {
    sheetOpener = opener;
    els.sheet.showModal();
  }
  focus.focus();
}

function closeSheet() {
  if (!els.sheet.open) return;
  if (activePanel === 'artist-releases') {
    artistBrowser.close();
    artistOpener = null;
    resetSearch();
  } else if (activePanel === 'search') resetSearch();
  clearPlaylistLink();
  activePanel = null;
  playlistOpener = selectedPlaylist = null;
  els.sheetToast.textContent = '';
  els.sheet.close();
  sheetOpener.focus();
  sheetOpener = null;
}

function backFromSheet() {
  if (activePanel === 'artist-releases') {
    artistBrowser.close();
    openSheet('search', 'Search', undefined, artistOpener?.isConnected ? artistOpener : searchInput);
    artistOpener = null;
  } else if (activePanel === 'playlist') {
    openSheet('playlists', 'Playlists');
    if (playlistOpener?.isConnected) playlistOpener.focus();
    playlistOpener = selectedPlaylist = null;
  } else {
    closeSheet();
  }
}

els.settingsBack.addEventListener('click', backFromSheet);
function handleSheetBack(e) {
  e.preventDefault();
  backFromSheet();
}

els.sheet.addEventListener('cancel', handleSheetBack);
els.sheet.addEventListener('keydown', e => {
  if (e.key === 'Escape') handleSheetBack(e);
});

function setButtonLabel(button, label) {
  button.title = label;
  button.setAttribute('aria-label', label);
}

for (const opener of [els.settingsBtn, els.settingsAuthBtn]) {
  opener.addEventListener('click', () => {
    for (const section of connectedSettings) section.hidden = !authenticated;
    openSheet('settings', 'Settings', opener);
    if (authenticated) send({ action: 'get-notif-settings' });
    loadShortcuts();
  });
}

// --- Settings: Client ID ---

$('settings-client').addEventListener('submit', e => {
  e.preventDefault();
  const id = els.sClientId.value.trim();
  if (!id || id.length < 10) {
    showToast('Invalid Client ID');
    return;
  }
  send({ action: 'set-client-id', clientId: id });
});

// --- Settings: Notifications ---

[els.notifLiked, els.notifFocus].forEach(cb => {
  cb.addEventListener('change', () => {
    send({
      action: 'set-notif-settings',
      settings: {
        liked: els.notifLiked.checked,
        focus: els.notifFocus.checked
      }
    });
    showToast('Notification settings updated');
  });
});

// --- Settings: Clear Data ---

function resetClearDataButton() {
  els.sClearData.disabled = false;
  els.sClearData.textContent = 'Clear';
}

els.sClearData.addEventListener('click', () => {
  els.sClearData.disabled = true;
  els.sClearData.textContent = 'Clearing…';
  if (!send({ action: 'clear-analytics' })) {
    resetClearDataButton();
    showToast('Could not contact ShardTune. Try again.');
  }
});

// --- Settings: Shortcuts ---

function loadShortcuts() {
  chrome.commands.getAll(commands => {
    els.shortcutsList.innerHTML = commands
      .filter(cmd => cmd.name !== '_execute_action')
      .map(cmd => {
        const key = cmd.shortcut || 'Not set';
        const notSet = !cmd.shortcut;
        return `<div class="s-shortcut">
          <span>${esc(cmd.description || cmd.name)}</span>
          <kbd class="${notSet ? 's-kbd-unset' : ''}">${esc(key)}</kbd>
        </div>`;
      }).join('');
  });
}

els.sConfigureShortcuts.addEventListener('click', () => {
  chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
});

// --- Check for Updates ---

els.sCheckUpdate.addEventListener('click', () => {
  els.sCheckUpdate.textContent = 'Checking...';
  els.sCheckUpdate.disabled = true;
  send({ action: 'check-for-updates' });
});

function showUpdateStatus(updateInfo) {
  if (updateInfo?.error) {
    els.updateStatus.textContent = `Could not check for updates: ${updateInfo.error}`;
  } else if (updateInfo?.available) {
    els.updateStatus.textContent = `Update available: v${updateInfo.remoteVersion}`;
    const url = updateInfo.releaseUrl;
    if (url?.startsWith('https://github.com/hett-patell/ShardTune/releases/')) {
      const link = document.createElement('a');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'View on GitHub';
      els.updateStatus.append(' · ', link);
    }
  } else {
    els.updateStatus.textContent = "You're on the latest version";
  }
  els.sCheckUpdate.textContent = 'Check for updates';
  els.sCheckUpdate.disabled = false;
}

// --- Search ---

const searchInput = $('search-input');
const searchResults = $('music-search-results');
const podcastResults = $('podcast-search-results');
const searchTabs = [$('search-music-tab'), $('search-podcasts-tab')];
let searchTimeout = null;
let searchSeq = 0;
let podcastMode = false;

function currentSearchResults() {
  return podcastMode ? podcastResults : searchResults;
}

function selectSearchMode(podcasts) {
  podcastMode = podcasts;
  searchResults.hidden = podcasts;
  podcastResults.hidden = !podcasts;
  $('podcast-source').hidden = !podcasts;
  searchInput.placeholder = podcasts ? 'Show or episode' : 'Track or artist';
  searchTabs.forEach((tab, index) => {
    const selected = podcasts === (index === 1);
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
  });
}

function searchHint() {
  const what = podcastMode ? 'a show or episode' : 'a track or artist';
  currentSearchResults().innerHTML = `<p class="empty">Enter at least two characters to find ${what}.</p>`;
}

function resetSearch() {
  clearTimeout(searchTimeout);
  searchSeq++;
  selectSearchMode(false);
  searchInput.value = '';
  podcastResults.textContent = '';
  searchHint();
}

function searchDisconnected() {
  clearTimeout(searchTimeout);
  searchSeq++;
  currentSearchResults().innerHTML = '<p class="empty">Connection lost. Once reconnected, edit your search to try again.</p>';
}

$('search-btn').addEventListener('click', e => {
  resetSearch();
  openSheet('search', 'Search', e.currentTarget, searchInput);
});

function searchCatalog() {
  clearTimeout(searchTimeout);
  const seq = ++searchSeq;
  const query = searchInput.value.trim();
  if (query.length < 2) {
    searchHint();
    return;
  }
  currentSearchResults().innerHTML = '<p class="empty">Searching…</p>';
  const types = podcastMode ? ['show', 'episode'] : ['track', 'artist'];
  searchTimeout = setTimeout(() => {
    if (activePanel !== 'search' || seq !== searchSeq) return;
    if (!send({ action: 'search', query, types, limit: 8, seq })) searchDisconnected();
  }, 300);
}

searchInput.addEventListener('input', searchCatalog);
searchTabs.forEach((tab, index) => {
  tab.addEventListener('click', () => {
    if (podcastMode === (index === 1)) return;
    selectSearchMode(index === 1);
    searchCatalog();
  });
  tab.addEventListener('keydown', event => {
    let next;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowRight': next = 1 - index; break;
      case 'Home': next = 0; break;
      case 'End': next = 1; break;
      default: return;
    }
    event.preventDefault();
    searchTabs[next].focus();
    searchTabs[next].click();
  });
});

function renderSearchRow(item, type) {
  const isArtist = type === 'artist';
  const images = isArtist ? item.images : item.album?.images;
  const img = images?.[2]?.url || images?.[0]?.url || '';
  const subtitle = isArtist ? 'Artist' : (item.artists?.map(a => a.name).join(', ') || '');
  const name = esc(item.name);
  const uri = esc(item.uri);
  return `<div class="row search-result-item">
    <button type="button" class="row-main search-play" data-uri="${uri}" data-type="${type}" title="Play ${name}">
      <span class="row-art${isArtist ? ' round' : ''}">${img ? `<img src="${safeImg(img)}" alt="">` : ''}</span>
      <span><span class="row-name">${name}</span><span class="row-sub">${esc(subtitle)}</span></span>
    </button>
    ${isArtist ? artistBrowseAction(item.uri, item.name) : `<button type="button" class="icon-btn search-action-btn" data-uri="${uri}" aria-label="Add ${name} to queue" title="Add to queue">
      <svg class="icon" aria-hidden="true"><use href="ui.svg#plus"></use></svg>
    </button>`}
  </div>`;
}

function renderSearchResults(data, error) {
  if (error) {
    searchResults.innerHTML = `<p class="empty">${esc(error)}</p>`;
    return;
  }

  let html = '';
  const displayed = new Set();
  const best = data?.best_match?.items?.[0];
  const bestType = best?.type || best?.uri?.split(':')[1];
  if (best?.uri && (bestType === 'track' || bestType === 'artist')) {
    html += `<section aria-label="Best match"><p class="row-sub">Best match</p>${renderSearchRow(best, bestType)}</section>`;
    displayed.add(best.uri);
  }

  for (const [type, items, limit] of [
    ['artist', data?.artists?.items, 3],
    ['track', data?.tracks?.items, 5],
  ]) {
    let shown = 0;
    for (const item of items || []) {
      if (!item?.uri || displayed.has(item.uri)) continue;
      html += renderSearchRow(item, type);
      displayed.add(item.uri);
      if (++shown === limit) break;
    }
  }

  searchResults.innerHTML = html || '<p class="empty">No results found</p>';

  searchResults.querySelectorAll('.search-play').forEach(el => {
    el.addEventListener('click', () => {
      const uri = el.dataset.uri;
      const type = el.dataset.type;
      if (!uri) return;
      // Play based on type - artists need context_uri
      if (type === 'artist') {
        send({ action: 'play', contextUri: uri });
      } else {
        send({ action: 'play', uris: [uri] });
        const trackId = uri.split(':').pop();
        if (trackId) {
          currentTrackId = trackId;
          isTrackSaved = false;
          updateLikeButton();
          checkIfTrackSaved(trackId);
        }
      }
      closeSheet();
      setPlaying(true);
      startProgressTimer();
    });
  });

  searchResults.querySelectorAll('.search-action-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const uri = btn.dataset.uri;
      if (!uri) return;
      send({ action: 'add-to-queue', uri });
    });
  });
}

searchResults.addEventListener('click', event => {
  const button = event.target.closest('.artist-browse');
  if (!button || activePanel !== 'search' || !authenticated) return;
  artistOpener = button;
  openSheet('artist-releases', 'Releases: ' + (button.dataset.artistName || 'Artist'));
  artistBrowser.open(button.dataset.artistId);
});

// --- Waveform ---

const BAR_COUNT = 32;
const cachedBars = [];

function initWaveform() {
  for (let i = 0; i < BAR_COUNT; i++) {
    const bar = document.createElement('div');
    bar.className = 'bar';
    bar.style.setProperty('--d', `${i * 0.06}s`);
    bar.style.setProperty('--h', `${3 + ((i * 7 + 5) % 18)}px`);
    els.waveform.appendChild(bar);
    cachedBars.push(bar);
  }
}

function updateWaveform(state) {
  if (!cachedBars.length) return;

  const progress = state?.progress_ms || 0;
  const duration = state?.item?.duration_ms || 1;
  const pct = progress / duration;
  const activeCount = Math.floor(pct * BAR_COUNT);
  const isPlaying = state?.is_playing === true;

  cachedBars.forEach((bar, i) => {
    bar.classList.toggle('active', i < activeCount);
    bar.classList.toggle('playing', isPlaying && i < activeCount);
  });
}

initWaveform();

// --- Auth ---

els.authBtn.addEventListener('click', () => {
  els.authBtnLabel.textContent = 'Connecting…';
  els.authBtn.disabled = true;
  els.authError.classList.add('hidden');
  send({ action: 'authenticate' });
});

function showAuth() {
  if (authenticated) closeSheet();
  resetPlayerView();
  els.authScreen.classList.remove('hidden');
  els.playerScreen.classList.add('hidden');
  authenticated = false;
  stopProgressTimer();
}

let playerDataRequested = false;
const playerDataTimers = [];

function resetPlayerDataRequests() {
  playerDataRequested = false;
  for (const request of playerDataTimers) clearTimeout(request);
  playerDataTimers.length = 0;
}

function resetPlayerView() {
  userName = null;
  updateGreeting();
  sessionReady = false;
  resetPlayerDataRequests();
  setSleepExpiry(null);
  currentState = null;
  currentTrackUri = null;
  currentTrackId = null;
  isTrackSaved = false;
  lastDeviceId = null;
  availableDeviceList = [];
  seeking = changingVolume = false;
  stopProgressTimer();
  els.trackName.textContent = 'Not playing';
  els.trackSub.textContent = '—';
  els.albumName.textContent = '';
  setArtwork();
  els.copyBtn.classList.add('hidden');
  els.likeBtn.classList.add('hidden');
  setPlaying(false, 'Playback');
  renderVolume(null);
  renderProgress(0, 0);
  updateWaveform(null);
  confirmedShuffle = false;
  confirmedRepeat = 'off';
  resetControls();
  setPollingStatus();
  els.queueList.innerHTML = '<p class="empty">Waiting for playback…</p>';
  els.playlistsList.innerHTML = '<p class="empty">Waiting for playlists…</p>';
  els.playlistItems.innerHTML = '';
  clearPlaylistLink();
  $('playlist-source').removeAttribute('href');
  els.deviceDropdown.innerHTML = '';
}

function showPlayer() {
  if (!authenticated) return;
  if (sheetOpener === els.settingsAuthBtn) closeSheet();
  els.authScreen.classList.add('hidden');
  els.playerScreen.classList.remove('hidden');
  updateGreeting();
}

function requestPlayerData() {
  if (!sessionReady || pollingPaused || playerDataRequested) return;
  playerDataRequested = true;
  if (!send({ action: 'get-queue' })) return;
  playerDataTimers.push(
    setTimeout(() => send({ action: 'get-profile' }), 400),
    setTimeout(() => send({ action: 'get-playlists' }), 600),
  );
  checkIfTrackSaved(currentTrackId);
}

function showAuthError(message) {
  els.authBtnLabel.textContent = 'Connect Spotify';
  els.authBtn.disabled = false;
  els.authError.textContent = typeof message === 'string' ? message : (message?.message || 'Authentication failed');
  els.authError.classList.remove('hidden');
}

// --- Progress Timer (smooth local interpolation between polls) ---

function startProgressTimer() {
  stopProgressTimer();
  progressTimer = setInterval(() => {
    if (!currentState?.is_playing || !currentState?.item) return;
    const duration = currentState.item.duration_ms || 1;
    currentState.progress_ms = Math.min(currentState.progress_ms + 1000, duration);
    renderProgress(currentState.progress_ms, duration);
    updateWaveform(currentState);
  }, 1000);
}

function stopProgressTimer() {
  if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
}

// --- State Rendering ---

function setPlaying(playing, status = playing ? 'Now playing' : 'Paused') {
  els.iconPlay.classList.toggle('hidden', playing);
  els.iconPause.classList.toggle('hidden', !playing);
  els.playbackStatus.dataset.playing = String(playing);
  els.playbackStatus.textContent = status;
  setButtonLabel(els.playBtn, playing ? 'Pause' : 'Play');
}

function setArtwork(url) {
  if (!/^https:\/\//i.test(url || '')) {
    els.albumArt.removeAttribute('src');
    els.artLink.classList.add('hidden');
    els.artPlaceholder.classList.remove('hidden');
  } else if (els.albumArt.getAttribute('src') !== url) {
    els.albumArt.src = url;
    els.artLink.classList.remove('hidden');
    els.artPlaceholder.classList.add('hidden');
  }
}

els.albumArt.addEventListener('error', () => {
  els.artLink.classList.add('hidden');
  els.artPlaceholder.classList.remove('hidden');
});

function setDeviceLabel(name) {
  els.deviceLabel.textContent = name || 'Choose device';
  setButtonLabel(els.deviceTrigger, name ? `Choose device. Current: ${name}` : 'Choose device');
}

function setRangeFill(input, ratio) {
  input.style.setProperty('--fill', `${Math.max(0, Math.min(1, ratio)) * 100}%`);
}

function renderProgress(position, duration) {
  if (seeking) return;
  els.progressTrack.disabled = !duration;
  els.progressTrack.max = duration || 1;
  els.progressTrack.value = position;
  setRangeFill(els.progressTrack, duration ? position / duration : 0);
  els.progressTrack.setAttribute('aria-valuetext', duration ? `${fmt(position)} of ${fmt(duration)}` : 'Unavailable');
  els.timeCurrent.textContent = fmt(position);
  els.timeTotal.textContent = fmt(duration);
}

function renderVolume(device) {
  const volume = device && device.supports_volume !== false ? device.volume_percent ?? 0 : null;
  els.volTrack.disabled = volume === null;
  if (changingVolume && volume !== null) return;
  els.volTrack.value = volume ?? 0;
  setRangeFill(els.volTrack, (volume ?? 0) / 100);
  els.volPct.textContent = volume === null ? '—' : `${volume}%`;
}

function setShuffle(enabled) {
  shuffleState = enabled;
  els.shuffleBtn.setAttribute('aria-pressed', String(enabled));
  els.queueNote.classList.toggle('hidden', !enabled);
}

function setRepeat(mode) {
  repeatState = mode;
  els.repeatBtn.dataset.mode = mode;
  els.repeatBtn.setAttribute('aria-pressed', String(mode !== 'off'));
  setButtonLabel(els.repeatBtn, `Repeat: ${mode}`);
}

function resetControls() {
  pendingControls.clear();
  setShuffle(confirmedShuffle);
  setRepeat(confirmedRepeat);
}

function renderState(state, availableDevices, controlsCurrent) {
  if (controlsCurrent && !pendingControls.has('shuffle')) {
    confirmedShuffle = state?.shuffle_state === true;
    setShuffle(confirmedShuffle);
  }
  if (controlsCurrent && !pendingControls.has('repeat')) {
    confirmedRepeat = state?.repeat_state || 'off';
    setRepeat(confirmedRepeat);
  }
  if (!state || !state.item) {
    currentState = null;
    currentTrackUri = null;
    currentTrackId = null;
    isTrackSaved = false;
    els.trackName.textContent = 'Not playing';
    const devices = (availableDevices || []).filter(d => !d.is_restricted);
    availableDeviceList = devices;
    if (devices.length > 0) {
      const active = devices.find(d => d.is_active) || devices[0];
      lastDeviceId = active.id;
      const label = devices.length > 1
        ? `${active.name} + ${devices.length - 1} more`
        : active.name;
      els.trackSub.textContent = `Ready on ${label}`;
      setDeviceLabel(active.name);
    } else {
      availableDeviceList = [];
      lastDeviceId = null;
      els.trackSub.textContent = 'Open Spotify on a device';
      setDeviceLabel();
    }
    els.albumName.textContent = '';
    setArtwork();
    els.copyBtn.classList.add('hidden');
    els.likeBtn.classList.add('hidden');
    setPlaying(false, 'Playback');
    renderVolume(null);
    seeking = changingVolume = false;
    renderProgress(0, 0);
    updateWaveform(null);
    stopProgressTimer();
    return;
  }

  const track = state.item;

  if (currentState?.item?.id === track.id && state.is_playing) {
    const drift = Math.abs((currentState.progress_ms || 0) - (state.progress_ms || 0));
    if (drift < 2000) {
      state.progress_ms = currentState.progress_ms;
    }
  }

  currentState = state;
  currentTrackUri = track.external_urls?.spotify || null;
  
  // Check if track changed and update like button + queue
  if (track.id !== currentTrackId) {
    currentTrackId = track.id;
    isTrackSaved = false;
    updateLikeButton();
    if (!pollingPaused) {
      checkIfTrackSaved(track.id);
      send({ action: 'get-queue' });
    }
  }

  els.likeBtn.classList.toggle('hidden', !track.id);
  els.trackName.textContent = track.name || 'Unknown';
  els.trackSub.textContent = track.artists?.map(a => a.name).join(', ') || 'Unknown';
  els.albumName.textContent = track.album?.name || '';
  setArtwork(track.album?.images?.[1]?.url || track.album?.images?.[0]?.url);

  if (state.device) lastDeviceId = state.device.id;
  setDeviceLabel(state.device?.name);
  els.copyBtn.classList.toggle('hidden', !currentTrackUri);

  setPlaying(Boolean(state.is_playing));
  renderProgress(state.progress_ms || 0, track.duration_ms || 0);
  renderVolume(state.device);

  updateWaveform(state);

  if (state.is_playing) {
    startProgressTimer();
  } else {
    stopProgressTimer();
  }
}

function renderAnalytics(data) {
  if (!data) return;
  const { session, streak } = data;

  if (session) {
    els.statMin.textContent = Math.round(session.totalListenMs / 60000);
    els.statSkips.textContent = session.skips;
    els.statArtists.textContent = session.artistCount;
  }

  if (streak) {
    els.statStreak.textContent = `${streak.count}d`;
  }
}

function renderQueue(data) {
  // The queue can legitimately contain the same track more than once (for
  // example repeat-one or a user-added duplicate), so preserve every entry.
  // (The API does NOT expose true shuffle order — best-effort under shuffle.)
  const tracks = (data?.queue || []).filter(t => t && t.id).slice(0, 3);

  if (!tracks.length) {
    els.queueList.innerHTML = '<p class="empty">Queue empty</p>';
    return;
  }

  els.queueList.innerHTML = tracks.map((t, i) => {
    const artUrl = t.album?.images?.[1]?.url || t.album?.images?.[0]?.url || '';
    const artHtml = artUrl ? `<img src="${safeImg(artUrl)}" alt="">` : '';
    const dur = fmt(t.duration_ms || 0);
    const artists = t.artists || [];
    const artist = artists.length > 1 ? `${artists[0].name}...` : (artists[0]?.name || '');
    const uri = t.uri || '';
    const contextUri = t.album?.uri || '';
    const trackData = JSON.stringify({ name: t.name || '', artist, artUrl, album: t.album?.name || '', url: t.external_urls?.spotify, durationMs: t.duration_ms || 0 });
    return `
      <button type="button" class="row q-item" data-uri="${esc(uri)}" data-id="${esc(t.id || '')}" data-context-uri="${esc(contextUri)}" data-track="${esc(trackData)}">
        <span class="row-num">${String(i + 1).padStart(2, '0')}</span>
        <span class="row-art">${artHtml}</span>
        <span class="row-main">
          <span class="row-name">${esc(t.name || '')}</span>
          <span class="row-sub">${esc(artist)}</span>
        </span>
        <span class="row-time">${dur}</span>
      </button>`;
  }).join('');

  els.queueList.querySelectorAll('.q-item[data-uri]').forEach(el => {
    el.addEventListener('click', () => {
      const uri = el.dataset.uri;
      const contextUri = el.dataset.contextUri;
      if (!uri) return;
      if (contextUri) {
        send({ action: 'play', contextUri, offset: { uri } });
      } else {
        send({ action: 'play', uris: [uri] });
      }
      // Optimistic UI update
      const track = JSON.parse(el.dataset.track);
      els.trackName.textContent = track.name;
      els.trackSub.textContent = track.artist;
      els.albumName.textContent = track.album;
      setArtwork(track.artUrl);
      currentTrackUri = track.url || null;
      els.copyBtn.classList.toggle('hidden', !currentTrackUri);
      renderProgress(0, track.durationMs);
      currentState = { is_playing: true, progress_ms: 0, item: { duration_ms: track.durationMs } };
      currentTrackId = el.dataset.id;
      isTrackSaved = false;
      updateLikeButton();
      els.likeBtn.classList.toggle('hidden', !currentTrackId);
      checkIfTrackSaved(currentTrackId);
      setPlaying(true);
      startProgressTimer();
    });
  });
}

// --- Playlists ---

const playlistLinkInput = $('playlist-link-input');
const playlistLinkError = $('playlist-link-error');
const playlistPrev = $('playlist-prev');
const playlistNext = $('playlist-next');
const playlistRetry = $('playlist-retry');
const playlistPageStatus = $('playlist-page-status');
const playlistSource = $('playlist-source');
const playlistPageControls = [playlistPrev, playlistNext, playlistRetry];
let playlistRequestSeq = 0;

function clearPlaylistLink() {
  playlistLinkInput.value = '';
  playlistLinkInput.removeAttribute('aria-invalid');
  playlistLinkError.textContent = '';
}

playlistLinkInput.addEventListener('input', () => {
  playlistLinkInput.removeAttribute('aria-invalid');
  playlistLinkError.textContent = '';
});

$('playlist-link-form').addEventListener('submit', e => {
  e.preventDefault();
  const id = parsePlaylistLink(playlistLinkInput.value);
  if (!id) {
    playlistLinkInput.setAttribute('aria-invalid', 'true');
    playlistLinkError.textContent = 'Paste an open.spotify.com playlist link or a spotify:playlist: URI.';
    playlistLinkInput.focus();
    return;
  }
  clearPlaylistLink();
  openPlaylistBrowser(id, 'Shared playlist', playlistLinkInput);
});

function renderPlaylists(data) {
  if (!Array.isArray(data?.items)) {
    els.playlistsList.innerHTML = '<p class="empty">Could not read your playlist library.</p>';
    return;
  }
  const rows = [];
  for (const p of data.items.slice(0, 8)) {
    const pid = parsePlaylistLink(p?.uri || 'spotify:playlist:' + p?.id);
    if (!pid) continue;
    const artUrl = p.images?.[2]?.url || p.images?.[0]?.url || '';
    const artHtml = artUrl ? `<img src="${safeImg(artUrl)}" alt="">` : '';
    rows.push(`<button type="button" class="row playlist-item" data-pid="${pid}" title="${esc(p.name || '')}">
        <span class="row-art">${artHtml}</span>
        <span class="row-main row-name">${esc(p.name || '')}</span>
      </button>`);
  }
  els.playlistsList.innerHTML = rows.join('') || '<p class="empty">No playlists in your library.</p>';
}

els.playlistsList.addEventListener('click', e => {
  const row = e.target.closest('button.playlist-item');
  if (row) openPlaylistBrowser(row.dataset.pid, row.querySelector('.row-name').textContent || 'Playlist', row);
});

$('playlists-btn').addEventListener('click', e => {
  openSheet('playlists', 'Playlists', e.currentTarget);
});

function playFromPlaylist(position = null) {
  const playlist = selectedPlaylist;
  if (!playlist?.canPlayContext) return;
  if (position !== null && (playlist.loading || !Number.isSafeInteger(position) || position < 0)) return;
  const { contextUri } = playlist;
  const command = position === null ? { action: 'play-playlist', contextUri }
    : { action: 'play', contextUri, offset: { position } };
  if (!send({ ...command, deviceId: lastDeviceId })) {
    showToast('Could not reach ShardTune. Try again.');
    return;
  }
  setPlaying(true);
  startProgressTimer();
  closeSheet();
}

els.playlistPlay.addEventListener('click', () => playFromPlaylist());
els.playlistItems.addEventListener('click', e => {
  const row = e.target.closest('button.pl-track');
  if (row) playFromPlaylist(Number(row.dataset.position));
});

function openPlaylistBrowser(pid, name, opener) {
  const contextUri = 'spotify:playlist:' + pid;
  selectedPlaylist = { pid, contextUri, history: [], loading: false, canPlayContext: false };
  playlistOpener = opener;
  playlistSource.href = 'https://open.spotify.com/playlist/' + pid;
  openSheet('playlist', name);
  requestPlaylistPage(0);
}

function requestPlaylistPage(offset) {
  const p = selectedPlaylist;
  if (!p || p.loading) return;
  p.loading = true;
  p.offset = offset;
  p.nextOffset = null;
  p.seq = ++playlistRequestSeq;
  els.playlistPlay.disabled = !p.canPlayContext;
  p.pageOpener = playlistPageControls.includes(document.activeElement) ? document.activeElement : null;
  playlistPageStatus.textContent = 'Loading playlist items…';
  if (p.pageOpener) playlistPageStatus.focus({ preventScroll: true });
  playlistPrev.hidden = !p.history.length;
  playlistPrev.disabled = true;
  playlistNext.hidden = playlistRetry.hidden = true;
  els.playlistItems.setAttribute('aria-busy', 'true');
  els.playlistItems.replaceChildren();
  if (!send({ action: 'get-playlist-tracks', playlistId: p.pid, offset, limit: PLAYLIST_PAGE_SIZE, seq: p.seq })) {
    showPlaylistReadError('Could not reach ShardTune. Try again.');
  }
}

playlistNext.addEventListener('click', () => {
  const p = selectedPlaylist;
  if (!p || p.loading || p.nextOffset == null) return;
  p.history.push(p.offset);
  requestPlaylistPage(p.nextOffset);
  sheetBody.scrollTop = 0;
});

playlistPrev.addEventListener('click', () => {
  const p = selectedPlaylist;
  if (!p || p.loading || !p.history.length) return;
  requestPlaylistPage(p.history.pop());
  sheetBody.scrollTop = 0;
});

playlistRetry.addEventListener('click', () => {
  if (selectedPlaylist) requestPlaylistPage(selectedPlaylist.offset);
});

function restorePlaylistPageFocus(p, preferred = p.pageOpener) {
  const restore = p.pageOpener && document.activeElement === playlistPageStatus;
  p.pageOpener = null;
  if (!restore) return;
  const target = [preferred, playlistNext, playlistPrev, playlistSource]
    .find(control => control && !control.hidden && !control.disabled);
  target?.focus();
}

function showPlaylistReadError(message, status) {
  const p = selectedPlaylist;
  if (!p) return;
  p.loading = false;
  if (status === 403 || status === 404) p.canPlayContext = false;
  els.playlistPlay.disabled = !p.canPlayContext;
  playlistPageStatus.textContent = '';
  els.playlistItems.removeAttribute('aria-busy');
  els.playlistItems.innerHTML = `<p class="empty">${esc(message)}</p>`;
  playlistPrev.disabled = false;
  playlistNext.hidden = true;
  playlistRetry.hidden = false;
  restorePlaylistPageFocus(p, playlistRetry);
}

function renderPlaylistTracks(data) {
  const p = selectedPlaylist;
  if (activePanel !== 'playlist' || !p?.loading || data?.playlistId !== p.pid ||
      data.offset !== p.offset || data.seq !== p.seq) return;
  if (data.error) return showPlaylistReadError(data.error, data.status);
  const view = playlistPageView(data.items, p.offset, p.pid);
  if (!view) return showPlaylistReadError('Could not read Spotify’s playlist response.');
  p.loading = false;
  p.nextOffset = view.nextOffset;
  p.canPlayContext = view.total === null
    ? p.canPlayContext || view.count > 0 || view.nextOffset !== null : view.total > 0;
  playlistNext.hidden = p.nextOffset == null;
  playlistPrev.disabled = false;
  els.playlistPlay.disabled = !p.canPlayContext;
  els.playlistItems.removeAttribute('aria-busy');
  const start = p.offset + 1, end = p.offset + view.count;
  playlistPageStatus.textContent = view.count
    ? `Playlist positions ${start}–${end}${view.total == null ? '' : ' of ' + view.total}` : '';
  if (!view.rows.length) {
    const empty = !p.canPlayContext && view.nextOffset === null && !p.offset;
    els.playlistItems.innerHTML = empty ? '<p class="empty">This playlist is empty.</p>'
      : '<p class="empty">No playable items on this page.</p>';
    restorePlaylistPageFocus(p);
    return;
  }
  els.playlistItems.innerHTML = view.rows.map(({ item, position, episodeUrl }) => {
    const images = episodeUrl ? item.images : item.album?.images;
    const art = images?.[2]?.url || images?.[0]?.url;
    const byline = episodeUrl ? ['Episode', item.show?.name, 'Open in Spotify'].filter(Boolean).join(' · ')
      : item.artists?.map(a => a.name).join(', ');
    const contents = `<span class="row-num">${position}</span>
      <span class="row-art">${art ? `<img src="${safeImg(art)}" alt="">` : ''}</span>
      <span class="row-main"><span class="row-name">${esc(item.name || '')}</span>
        <span class="row-sub">${esc(byline || '')}</span></span>
      <span class="row-time">${fmt(item.duration_ms || 0)}</span>`;
    return episodeUrl
      ? `<a class="row pl-episode" href="${esc(episodeUrl)}" target="_blank" rel="noopener noreferrer">${contents}</a>`
      : `<button type="button" class="row pl-track" data-position="${position - 1}">${contents}</button>`;
  }).join('');
  restorePlaylistPageFocus(p);
}

// --- Transport Controls ---

els.playBtn.addEventListener('click', () => {
  if (currentState?.is_playing) {
    send({ action: 'pause' });
    currentState.is_playing = false;
    setPlaying(false);
    stopProgressTimer();
  } else if (!currentState?.item && availableDeviceList.length > 1) {
    showPlayDevicePicker();
  } else {
    playOnDevice(lastDeviceId || undefined);
  }
});

function playOnDevice(deviceId) {
  send({ action: 'play', deviceId });
  if (currentState) currentState.is_playing = true;
  setPlaying(true);
  if (activePanel === 'devices') closeSheet();
  startProgressTimer();
}

function showPlayDevicePicker() {
  openSheet('devices', 'Play on a device', els.playBtn);
  els.deviceDropdown.innerHTML = availableDeviceList.map(d => `
    <button type="button" class="row device-option" data-play-id="${esc(d.id)}">
      <span class="row-main">
        <span class="row-name">${esc(d.name)}</span>
        <span class="row-sub">${esc(d.type)} · Play here</span>
      </span>
    </button>`).join('');

  els.deviceDropdown.querySelectorAll('.device-option[data-play-id]').forEach(el => {
    el.addEventListener('click', () => {
      lastDeviceId = el.dataset.playId;
      playOnDevice(el.dataset.playId);
    });
  });
}

els.nextBtn.addEventListener('click', () => send({ action: 'next' }));
els.prevBtn.addEventListener('click', () => send({ action: 'previous' }));

function sendControl(msg) {
  msg.seq = ++controlSeq;
  if (!send(msg)) {
    showToast('Could not contact ShardTune. Try again.');
    return false;
  }
  pendingControls.set(msg.action, msg.seq);
  return true;
}

els.shuffleBtn.addEventListener('click', () => {
  const state = !shuffleState;
  if (sendControl({ action: 'shuffle', state })) setShuffle(state);
});

els.repeatBtn.addEventListener('click', () => {
  const modes = ['off', 'context', 'track'];
  const mode = modes[(modes.indexOf(repeatState) + 1) % modes.length];
  if (sendControl({ action: 'repeat', mode })) setRepeat(mode);
});

// --- Seek ---

els.progressTrack.addEventListener('input', () => {
  seeking = true;
  const value = els.progressTrack.valueAsNumber;
  setRangeFill(els.progressTrack, value / Number(els.progressTrack.max));
  els.progressTrack.setAttribute('aria-valuetext', fmt(value));
  els.timeCurrent.textContent = fmt(value);
});
els.progressTrack.addEventListener('change', () => {
  seeking = false;
  if (!currentState?.item) return;
  const positionMs = Math.round(els.progressTrack.valueAsNumber);
  send({ action: 'seek', positionMs });
  currentState.progress_ms = positionMs;
  renderProgress(positionMs, currentState.item.duration_ms);
});
els.progressTrack.addEventListener('blur', () => { seeking = false; });

// --- Volume ---

els.volTrack.addEventListener('input', () => {
  changingVolume = true;
  const volume = els.volTrack.valueAsNumber;
  setRangeFill(els.volTrack, volume / 100);
  els.volPct.textContent = `${volume}%`;
});
els.volTrack.addEventListener('change', () => {
  changingVolume = false;
  send({ action: 'volume', percent: els.volTrack.valueAsNumber });
});
els.volTrack.addEventListener('blur', () => { changingVolume = false; });

// --- Copy Link ---

els.copyBtn.addEventListener('click', async () => {
  if (!currentTrackUri) return;
  try {
    await navigator.clipboard.writeText(currentTrackUri);
    els.copyBtn.classList.add('copied');
    setTimeout(() => els.copyBtn.classList.remove('copied'), 1500);
  } catch {}
});

// --- Like/Save Track ---

els.likeBtn.addEventListener('click', () => {
  if (!currentTrackId) return;
  send({ action: 'toggle-save', trackId: currentTrackId, saved: isTrackSaved });
});

function updateLikeButton() {
  els.likeBtn.setAttribute('aria-pressed', String(isTrackSaved));
  setButtonLabel(els.likeBtn, isTrackSaved ? 'Remove from library' : 'Save to library');
  els.likeBtn.querySelector('use').setAttribute('href', isTrackSaved ? 'ui.svg#check' : 'ui.svg#plus');
}

function checkIfTrackSaved(trackId) {
  if (!trackId) return;
  send({ action: 'check-saved', trackId });
}

// --- Sleep Timer ---

els.sleepBtn.addEventListener('click', () => {
  updateSleepBadge();
  openSheet('sleep', 'Sleep timer', els.sleepBtn);
});

els.sleepDropdown.addEventListener('click', e => {
  const option = e.target.closest('.sleep-option');
  if (!option) return;
  const minutes = Number(option.dataset.minutes);
  if (send({ action: 'set-sleep', minutes }) && minutes === 0) setSleepExpiry(null);
  closeSheet();
});

const sleepCustomInput = $('sleep-custom-input');

$('sleep-custom').addEventListener('submit', e => {
  e.preventDefault();
  send({ action: 'set-sleep', minutes: sleepCustomInput.valueAsNumber });
  closeSheet();
  sleepCustomInput.value = '';
});

function setSleepExpiry(expiresAt) {
  sleepExpiresAt = expiresAt;
  updateSleepBadge();
  if (sleepExpiresAt !== null && sleepInterval === null) {
    sleepInterval = setInterval(updateSleepBadge, 10000);
  }
}

function updateSleepBadge() {
  const remaining = Number.isFinite(sleepExpiresAt)
    ? Math.ceil((sleepExpiresAt - Date.now()) / 60000)
    : 0;
  if (remaining <= 0) {
    sleepExpiresAt = null;
    clearInterval(sleepInterval);
    sleepInterval = null;
    els.sleepBadge.classList.add('hidden');
    els.sleepCountdown.textContent = '';
    els.sleepStatus.textContent = 'No active timer.';
    return;
  }

  els.sleepBadge.classList.remove('hidden');
  els.sleepCountdown.textContent = `${remaining}m`;
  els.sleepStatus.textContent = `Timer active · ${remaining} min remaining.`;
}

// --- Device Picker ---

els.deviceTrigger.addEventListener('click', () => {
  openSheet('devices', 'Choose a device', els.deviceTrigger);
  els.deviceDropdown.innerHTML = '<p class="empty">Looking for devices…</p>';
  send({ action: 'get-devices' });
});

function renderDevices(data) {
  if (activePanel !== 'devices' || sheetOpener !== els.deviceTrigger) return;
  if (data?.error) {
    els.deviceDropdown.innerHTML = `<p class="empty">${esc(data.error)}</p>`;
    return;
  }
  const devices = (data?.devices || []).filter(d => !d.is_restricted);
  if (!devices.length) {
    els.deviceDropdown.innerHTML = '<p class="empty">No devices found</p>';
    return;
  }

  els.deviceDropdown.innerHTML = devices.map(d => `
    <button type="button" class="row device-option ${d.is_active ? 'active' : ''}" data-id="${esc(d.id)}">
      <span class="row-main">
        <span class="row-name">${esc(d.name)}</span>
        <span class="row-sub">${esc(d.type)}${d.is_active ? ' · Current device' : ''}</span>
      </span>
    </button>`).join('');

  els.deviceDropdown.querySelectorAll('.device-option[data-id]').forEach(el => {
    el.addEventListener('click', () => {
      send({ action: 'transfer', deviceId: el.dataset.id });
      closeSheet();
    });
  });
}

// --- Dashboard ---

for (const button of [els.dashboardBtn, els.dashboardAuthBtn]) {
  button.addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('dashboard/dashboard.html') });
  });
}

// --- Logout ---

els.logoutBtn.addEventListener('click', () => {
  // Keep the port reconnecting: after logout the popup stays open on the auth
  // screen and needs a live port to send 'authenticate' when the user logs back
  // in. Disabling reconnect here left the popup dead if the worker was evicted.
  send({ action: 'logout' });
  setSleepExpiry(null);
  userName = null;
  stopProgressTimer();
});

// --- Message Handling ---

function handleMessage(msg) {
  switch (msg.type) {
    case 'client-id-status':
      if (msg.data) {
        showSetupDone();
      } else {
        showSetupEditor();
      }
      break;
    case 'client-id-saved':
      showSetupDone();
      break;
    case 'auth-success': {
      const firstReady = !sessionReady;
      authenticated = true;
      sessionReady = true;
      if (msg.pollingPaused && !pollingPaused) setPollingStatus('Spotify playback polling is paused.');
      els.authBtnLabel.textContent = 'Connect Spotify';
      els.authBtn.disabled = false;
      els.authError.classList.add('hidden');
      showPlayer();
      if (firstReady) send({ action: 'get-sleep' });
      requestPlayerData();
      break;
    }
    case 'auth-error':
      showAuthError(msg.data);
      break;
    case 'state':
      if (!authenticated) return;
      showPlayer();
      renderState(msg.data, msg.devices, msg.controlsCurrent !== false);
      break;
    case 'control-settled':
      if (pendingControls.get(msg.action) === msg.seq) pendingControls.delete(msg.action);
      break;
    case 'quota-paused':
      setPollingStatus('Playback polling is paused because Spotify’s API quota was reached.');
      break;
    case 'playback-blocked':
      setPollingStatus(msg.data || 'Spotify blocked playback polling.');
      break;
    case 'quota-resumed':
      setPollingStatus();
      requestPlayerData();
      break;
    case 'analytics':
      if (!authenticated) return;
      renderAnalytics(msg.data);
      break;
    case 'queue':
      if (!authenticated) return;
      renderQueue(msg.data);
      break;
    case 'devices':
      if (!authenticated) return;
      renderDevices(msg.data);
      break;
    case 'profile': {
      if (!authenticated) return;
      const name = msg.data?.display_name || msg.data?.id;
      if (name) {
        userName = name;
        updateGreeting();
      }
      break;
    }
    case 'auth-required':
      showAuth();
      if (msg.data) {
        showAuthError(msg.data);
      } else {
        els.authBtnLabel.textContent = 'Connect Spotify';
        els.authBtn.disabled = false;
      }
      resetClearDataButton();
      break;
    case 'analytics-cleared':
      els.statMin.textContent = '0';
      els.statSkips.textContent = '0';
      els.statArtists.textContent = '0';
      els.statStreak.textContent = '0d';
      if (els.sClearData.disabled) showToast('Analytics data cleared');
      resetClearDataButton();
      break;
    case 'connection-error':
      showToast(msg.data);
      break;
    case 'sleep-set':
    case 'sleep-status':
      if (sessionReady) setSleepExpiry(msg.data?.expiresAt);
      break;
    case 'sleep-cleared':
    case 'sleep-fired':
      setSleepExpiry(null);
      break;
    case 'notif-settings':
      if (msg.data) {
        els.notifLiked.checked = msg.data.liked !== false;
        els.notifFocus.checked = msg.data.focus !== false;
      }
      break;
    case 'saved-status':
      if (!authenticated) return;
      if (msg.data?.trackId === currentTrackId) {
        isTrackSaved = msg.data.saved;
        updateLikeButton();
        if (msg.data.toggled) {
          showToast(isTrackSaved ? 'Saved to library' : 'Removed from library');
        }
      }
      break;
    case 'playlists':
      if (!authenticated) return;
      renderPlaylists(msg.data);
      break;
    case 'playlist-tracks':
      if (!authenticated) return;
      renderPlaylistTracks(msg.data);
      break;
    case 'artist-releases':
      if (authenticated && activePanel === 'artist-releases') artistBrowser.receive(msg);
      break;
    case 'update-info':
      showUpdateStatus(msg.data);
      break;
    case 'search-results':
      if (!authenticated) return;
      if (activePanel !== 'search' || msg.seq !== searchSeq) return;
      if (podcastMode) {
        podcastResults.innerHTML = msg.error
          ? `<p class="empty">${esc(msg.error)}</p>` : podcastResultsHTML(msg.data);
      } else {
        renderSearchResults(msg.data, msg.error);
      }
      break;
    case 'queue-added':
      if (!authenticated) return;
      showToast('Added to queue');
      setTimeout(() => send({ action: 'get-queue' }), 500);
      break;
    case 'error': {
      const errMsg = typeof msg.data === 'string' ? msg.data : (msg.data?.message || 'Something went wrong');
      console.error('ShardTune:', errMsg);
      showToast(errMsg);
      resetClearDataButton();
      break;
    }
  }
}

// --- Toast ---

let toastTimer = null;

function showToast(message) {
  clearTimeout(toastTimer);
  els.toast.textContent = els.sheetToast.textContent = '';
  const el = els.sheet.open ? els.sheetToast : els.toast;
  el.textContent = message;
  toastTimer = setTimeout(() => { el.textContent = ''; }, 2000);
}

connectPort();
