import * as spotify from './utils/spotify.js';
import * as analytics from './utils/analytics.js';
import * as storage from './utils/storage.js';
import * as buddylist from './utils/buddylist.js';
import * as notifs from './utils/notifications.js';
import { checkForUpdates, getUpdateInfo } from './utils/update.js';

const POLL_FAST = 5000;
const POLL_SLOW_MINUTES = 1;
const ALARM_POLL = 'shardtune-poll';
const ALARM_SLEEP = 'shardtune-sleep';
const ALARM_API_RESUME = 'shardtune-rate-limit';

let ports = new Set();
let pollInterval = null;
let lastState = null;
let lastPlaylists = null; // cached playlists for new connections
let lastHistory = null;   // cached history for new connections
let lastHistoryTime = 0;  // timestamp of last history fetch
let friendsCache = null;  // cached friend data
let friendsCacheTime = 0; // timestamp of last friend fetch
let lastStreakCount = -1; // last known streak count
let pausedTicks = 0;      // consecutive ticks with no playback
let isAuthenticated = false;
let polling = null;       // single-flight guard for poll()
let pollRequested = false;
let pollTimer = null;     // debounce timer for post-command refresh
let rateLimitedUntil = 0; // timestamp until which we should skip polling
let connectionError = null;

// --- Port Management ---

chrome.runtime.onConnect.addListener(port => {
  ports.add(port);
  port.onDisconnect.addListener(() => {
    ports.delete(port);
    if (ports.size === 0) {
      stopFastPolling();
      startSlowPolling();
    }
  });

  startFastPolling();
  // The slow alarm is left running as a durable fallback that survives
  // service-worker eviction; single-flight poll() collapses any overlap.

  if (isAuthenticated) {
    port.postMessage({ type: 'auth-success' });
    if (lastState) {
      port.postMessage({ type: 'state', data: lastState });
    }
    if (lastPlaylists) {
      port.postMessage({ type: 'playlists', data: lastPlaylists });
    }
    if (lastHistory) {
      port.postMessage({ type: 'history', data: lastHistory });
    }
  }
  if (connectionError) port.postMessage({ type: 'connection-error', data: connectionError });

  port.onMessage.addListener(msg => handlePortMessage(msg, port));
});

function broadcast(message) {
  for (const port of ports) {
    try { port.postMessage(message); } catch {}
  }
}

function clearWorkerCaches() {
  lastState = null;
  lastHistory = null;
  lastHistoryTime = 0;
  lastPlaylists = null;
  friendsCache = null;
  friendsCacheTime = 0;
  connectionError = null;
}

async function requireAuth(error) {
  isAuthenticated = false;
  pollRequested = false;
  rateLimitedUntil = 0;
  pausedTicks = 0;
  stopFastPolling();
  clearWorkerCaches();
  await Promise.all([
    chrome.alarms.clear(ALARM_POLL),
    chrome.alarms.clear(ALARM_SLEEP),
    chrome.alarms.clear(ALARM_API_RESUME),
    storage.remove('sleepTimer'),
    analytics.resetSession(),
    notifs.resetSession()
  ]);
  broadcast({ type: 'auth-required', data: error?.status ? error.message : undefined });
}

function collectApiError(errors, label) {
  return error => {
    if (error.code === 'AUTH_REQUIRED') throw error;
    errors.push(`${label}: ${error.message}`);
    return null;
  };
}

// --- Polling ---

function startFastPolling() {
  if (pollInterval) return;
  pollInterval = setInterval(poll, POLL_FAST);
  poll();
}

function stopFastPolling() {
  if (pollInterval) {
    clearInterval(pollInterval);
    pollInterval = null;
  }
}

function startSlowPolling() {
  chrome.alarms.create(ALARM_POLL, { periodInMinutes: POLL_SLOW_MINUTES });
}

// Single-flight: overlapping triggers (5s interval, 60s alarm, post-command
// refresh) share one in-flight poll instead of stacking concurrent requests
// that double-count listen time and risk 429s.
function poll() {
  if (polling) {
    pollRequested = true;
    return polling;
  }
  polling = doPoll().finally(() => {
    polling = null;
    if (pollRequested) {
      pollRequested = false;
      poll();
    }
  });
  return polling;
}

// Debounced refresh after a transport command — coalesces bursts (e.g. a
// volume drag) into a single trailing poll.
function schedulePoll(delay = 400) {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => { pollTimer = null; poll(); }, delay);
}

async function handleAlarm(alarm) {
  if (alarm.name === ALARM_POLL) {
    poll();
  }
  if (alarm.name === ALARM_SLEEP) {
    const expiresAt = await storage.get('sleepTimer');
    if (!expiresAt) return;
    try {
      await spotify.pause();
      await storage.remove('sleepTimer');
      broadcast({ type: 'sleep-fired' });
    } catch (err) {
      if (err.code === 'AUTH_REQUIRED') {
        await requireAuth(err);
        return;
      }
      broadcast({ type: 'error', data: { message: `Sleep timer couldn't pause playback: ${err.message}. Retrying in 1 minute.` } });
      chrome.alarms.create(ALARM_SLEEP, { delayInMinutes: 1 });
    }
  }
  if (alarm.name === ALARM_API_RESUME) {
    rateLimitedUntil = 0;
    if (ports.size > 0) startFastPolling();
    startSlowPolling();
  }
}

chrome.alarms.onAlarm.addListener(alarm => { handleAlarm(alarm).catch(() => {}); });

async function doPoll() {
  if (Date.now() < rateLimitedUntil) return;
  try {
    const state = await spotify.getPlayerState();
    lastState = state;
    connectionError = null;

    if (!isAuthenticated) {
      isAuthenticated = true;
      startSlowPolling();
      broadcast({ type: 'auth-success' });
    }

    const { trackChanged } = await analytics.processPlayerState(state);

    if (state) {
      if (state.is_playing) {
        // Streak is idempotent per day — safe to call each tick while playing.
        await analytics.updateStreak();
        // Peak hours / music memory count "plays" — increment once per track,
        // not per poll tick, so they don't skew with poll frequency.
        if (trackChanged && state.item) {
          await analytics.updateTrackAnalytics(analytics.energyProxy(state.item)).catch(() => {});
        }
        if (trackChanged && state.item) {
          notifs.onTrackChange(state.item).catch(() => {});
        }
      }
    }

    const session = analytics.getSession();

    if (state) {
      notifs.onPollTick(
        state.is_playing,
        session.totalListenMs,
        () => getFriendsCached({ allowMint: false })
      ).catch(() => {});
    }

    if (!state || !state.item) {
      const devData = await spotify.getDevices().catch(error => ({ error: error.message }));
      const devices = devData?.devices?.filter(d => !d.is_restricted) || [];
      broadcast({ type: 'devices', data: devData });
      broadcast({ type: 'state', data: state, devices });
    } else {
      broadcast({ type: 'state', data: state });
    }

    const streak = await analytics.getStreak();
    broadcast({ type: 'analytics', data: { session, streak } });

    // Auto-downshift to slow polling when paused or no device active
    if (!state || !state.is_playing) {
      pausedTicks++;
      if (pausedTicks > 6) { // ~30 seconds idle
        stopFastPolling();
        startSlowPolling();
      }
    } else {
      pausedTicks = 0;
      // Re-upshift when playback resumes while the popup is open. Without this,
      // a >30s pause downshifts to the 60s alarm and nothing ever restored the
      // 5s cadence (startFastPolling only ran on port connect), so live updates
      // stalled until the popup was reopened. Gated on an open port so a closed
      // popup stays on the efficient slow alarm; startFastPolling() is a no-op
      // if the interval is already running.
      if (ports.size > 0) startFastPolling();
    }
  } catch (err) {
    if (err.code === 'AUTH_REQUIRED') {
      await requireAuth(err);
      return;
    }

    if (err.code === 'INVALID_CLIENT') {
      connectionError = err.message;
      broadcast({ type: 'connection-error', data: connectionError });
      pollRequested = false;
      stopFastPolling();
      chrome.alarms.clear(ALARM_POLL);
      return;
    }

    if (err.message !== connectionError) {
      connectionError = err.message;
      broadcast({ type: 'connection-error', data: connectionError });
    }
    if (err.retryAt > Date.now()) {
      pollRequested = false;
      stopFastPolling();
      chrome.alarms.clear(ALARM_POLL);
      rateLimitedUntil = err.retryAt;
      chrome.alarms.create(ALARM_API_RESUME, { when: rateLimitedUntil });
    }
  }
}

// --- Cached Friend Fetch ---

const FRIENDS_CACHE_TTL = 30000; // 30 seconds
let friendsInFlight = null; // single-flight guard for getFriendActivity()

async function getFriendsCached({ allowMint = true, force = false } = {}) {
  if (!force && friendsCache && Date.now() - friendsCacheTime < FRIENDS_CACHE_TTL) {
    return friendsCache;
  }
  // Single-flight: the dashboard fires get-friends and get-vibe-sync ~50ms
  // apart, and both land here on a cold cache. Without sharing one in-flight
  // fetch, each call to getFriendActivity() can spawn its own background
  // open.spotify.com tab to mint a web token — two tabs racing.
  if (friendsInFlight) return friendsInFlight;
  friendsInFlight = buddylist.getFriendActivity({ allowMint })
    .then(data => {
      friendsCache = data;
      friendsCacheTime = Date.now();
      return data;
    })
    .finally(() => { friendsInFlight = null; });
  return friendsInFlight;
}

// --- Port Message Handling ---

async function handlePortMessage(msg, port) {
  try {
    switch (msg.action) {
      case 'check-client-id': {
        const has = await spotify.hasClientId();
        port.postMessage({ type: 'client-id-status', data: has });
        break;
      }
      case 'set-client-id': {
        await spotify.setClientId(msg.clientId);
        connectionError = null;
        rateLimitedUntil = 0;
        chrome.alarms.clear(ALARM_API_RESUME);
        if (ports.size > 0) startFastPolling();
        port.postMessage({ type: 'client-id-saved' });
        break;
      }
      case 'authenticate': {
        try {
          await spotify.authenticate();
          isAuthenticated = true;
          connectionError = null;
          rateLimitedUntil = 0;
          broadcast({ type: 'auth-success' });
          startSlowPolling();
          if (ports.size > 0) startFastPolling();
          await poll();
        } catch (err) {
          const message = err.message || 'Authentication failed';
          const isCancel = message.includes('canceled') ||
                           message.includes('cancelled') ||
                           message.includes('user closed') ||
                           message.includes('The user did not approve');
          port.postMessage({
            type: 'auth-error',
            data: isCancel ? 'Auth cancelled' : message
          });
        }
        break;
      }
      case 'play':
        await spotify.play(msg.deviceId, msg.uris, msg.contextUri, msg.offset);
        schedulePoll(300);
        break;
      case 'pause':
        await spotify.pause();
        schedulePoll(300);
        break;
      case 'next':
        await spotify.next();
        schedulePoll(500);
        break;
      case 'previous':
        await spotify.previous();
        schedulePoll(500);
        break;
      case 'seek':
        await spotify.seek(msg.positionMs);
        schedulePoll(300);
        break;
      case 'volume':
        await spotify.setVolume(msg.percent);
        schedulePoll(300);
        break;
      case 'shuffle':
        await spotify.setShuffle(msg.state);
        schedulePoll(300);
        break;
      case 'repeat':
        await spotify.setRepeat(msg.mode);
        schedulePoll(300);
        break;
      case 'transfer':
        await spotify.transferPlayback(msg.deviceId);
        schedulePoll(500);
        break;
      case 'get-devices': {
        const data = await spotify.getDevices();
        const devices = (data?.devices || []).filter(d => !d.is_restricted);
        broadcast({ type: 'devices', data: data ? { ...data, devices } : { devices: [] } });
        break;
      }
      case 'get-queue': {
        const queue = await spotify.getQueue();
        broadcast({ type: 'queue', data: queue });
        break;
      }
      case 'get-profile': {
        const profile = await spotify.getUserProfile();
        broadcast({ type: 'profile', data: profile });
        break;
      }
      case 'get-analytics': {
        await analytics.ensureReady();
        const session = analytics.getSession();
        const streak = await analytics.getStreak();
        const peakHours = await analytics.getPeakHours();
        broadcast({ type: 'analytics', data: { session, streak, peakHours } });
        break;
      }
      case 'get-history': {
        // Use cache if available and fresh (5 minutes), unless forced.
        if (!msg.force && lastHistory && Date.now() - lastHistoryTime < 300000) {
          broadcast({ type: 'history', data: lastHistory });
          break;
        }
        const errors = [];
        const [recent, topArtists, topTracks] = await Promise.all([
          spotify.getRecentlyPlayed(50).catch(collectApiError(errors, 'Listening Log')),
          spotify.getTopArtists('short_term', 20).catch(collectApiError(errors, 'Top Artists')),
          spotify.getTopTracks('short_term', 10).catch(collectApiError(errors, 'Top Tracks'))
        ]);

        let energyCurve = [];
        if (recent?.items?.length) {
          // Spotify deprecated /audio-features (403 for apps created after
          // 2024-11-27), so energy is derived from a deterministic local proxy.
          energyCurve = recent.items.map(item => {
            const t = item.track;
            return { label: t.name || 'Unknown', value: Math.round(analytics.energyProxy(t)), trackId: t.id };
          }).reverse();
        }

        const storedPeaks = await analytics.getPeakHours();

        const history = recent?.items?.map(item => {
          const t = item.track;
          return {
            id: t.id,
            name: t.name,
            artist: t.artists?.map(a => a.name).join(', ') || '',
            album: t.album?.name || '',
            artUrl: t.album?.images?.[0]?.url || '',
            startedAt: new Date(item.played_at).getTime(),
            durationMs: t.duration_ms || 0
          };
        })?.reverse() || [];

        const data = {
          energyCurve,
          peakHours: storedPeaks,
          history,
          topArtists: topArtists?.items || [],
          topTracks: topTracks?.items || [],
          errors
        };
        if (!errors.length) {
          lastHistory = data;
          lastHistoryTime = Date.now();
        }
        broadcast({ type: 'history', data });
        break;
      }
      case 'set-sleep': {
        if (msg.minutes > 0) {
          chrome.alarms.create(ALARM_SLEEP, { delayInMinutes: msg.minutes });
          const expiresAt = Date.now() + msg.minutes * 60000;
          await storage.set('sleepTimer', expiresAt);
          broadcast({ type: 'sleep-set', data: { expiresAt } });
        } else {
          chrome.alarms.clear(ALARM_SLEEP);
          await storage.remove('sleepTimer');
          broadcast({ type: 'sleep-cleared' });
        }
        break;
      }
      case 'get-sleep': {
        const expiresAt = await storage.get('sleepTimer');
        port.postMessage({ type: 'sleep-status', data: { expiresAt } });
        break;
      }
      case 'get-friends': {
        try {
          const friends = await getFriendsCached({ force: msg.force });
          broadcast({ type: 'friends', data: { friends } });
        } catch (e) {
          broadcast({ type: 'friends', data: { friends: [], error: e.message } });
        }
        break;
      }
      case 'get-vibe-sync': {
        try {
          const friends = await getFriendsCached({ force: msg.force });
          const myTrack = lastState?.item;
          const myEnergy = myTrack ? analytics.energyProxy(myTrack) : null;
          const myArtist = myTrack?.artists?.[0]?.name?.toLowerCase() || '';
          const myHour = new Date().getHours();

          const trackIds = [...new Set(friends
            .map(f => f.track.uri?.split(':').pop())
            .filter(Boolean))];

          const trackMap = new Map();
          if (trackIds.length) {
            const data = await spotify.getTracks(trackIds).catch(() => null);
            data?.tracks?.forEach((track, i) => {
              if (track) trackMap.set(trackIds[i], track);
            });
          }

          const results = friends.map(f => {
            const tid = f.track.uri?.split(':').pop();
            const track = trackMap.get(tid);
            const friendEnergy = track ? analytics.energyProxy(track) : null;
            const friendArtist = f.track.artist?.toLowerCase() || '';
            const friendHour = f.timestamp ? new Date(f.timestamp).getHours() : myHour;
            return { ...f, energy: friendEnergy, artist: friendArtist, hour: friendHour };
          });

          broadcast({ 
            type: 'vibe-sync', 
            data: { 
              myEnergy, 
              myArtist,
              myHour,
              friends: results 
            } 
          });
        } catch (e) {
          broadcast({ type: 'vibe-sync', data: { myEnergy: null, friends: [], error: e.message } });
        }
        break;
      }
      case 'get-music-memory': {
        const mem = await analytics.getMusicMemory();
        broadcast({ type: 'music-memory', data: mem });
        break;
      }
      case 'get-notif-settings': {
        port.postMessage({ type: 'notif-settings', data: await notifs.getSettingsAsync() });
        break;
      }
      case 'set-notif-settings': {
        await notifs.saveSettings(msg.settings);
        port.postMessage({ type: 'notif-settings', data: notifs.getSettings() });
        break;
      }
      case 'check-saved': {
        const result = await spotify.checkSavedTracks([msg.trackId]);
        broadcast({ type: 'saved-status', data: { trackId: msg.trackId, saved: result?.[0] || false } });
        break;
      }
      case 'toggle-save': {
        if (msg.saved) {
          await spotify.removeTrack(msg.trackId);
        } else {
          await spotify.saveTrack(msg.trackId);
        }
        broadcast({ type: 'saved-status', data: { trackId: msg.trackId, saved: !msg.saved, toggled: true } });
        break;
      }
      case 'get-playlists': {
        const playlists = await spotify.getUserPlaylists(msg.limit || 50);
        // Store for new connections
        lastPlaylists = playlists;
        // Use broadcast to ensure popup receives it even if port reconnects
        broadcast({ type: 'playlists', data: playlists });
        break;
      }
      case 'play-playlist': {
        await spotify.play(msg.deviceId, undefined, msg.contextUri);
        schedulePoll(300);
        break;
      }
      case 'get-top-items': {
        // Dashboard time-range toggle. Echo the requested range back so a fast
        // toggle can't render a stale window over a newer one.
        const range = ['short_term', 'medium_term', 'long_term'].includes(msg.range) ? msg.range : 'short_term';
        const errors = [];
        const [artists, tracks] = await Promise.all([
          spotify.getTopArtists(range, 20).catch(collectApiError(errors, 'Top Artists')),
          spotify.getTopTracks(range, 20).catch(collectApiError(errors, 'Top Tracks'))
        ]);
        port.postMessage({
          type: 'top-items',
          data: { range, topArtists: artists?.items || [], topTracks: tracks?.items || [], errors }
        });
        break;
      }
      case 'get-playlist-tracks': {
        const items = await spotify.getPlaylistItems(msg.playlistId, msg.limit);
        port.postMessage({
          type: 'playlist-tracks',
          data: { playlistId: msg.playlistId, contextUri: msg.contextUri, items }
        });
        break;
      }
      case 'get-update-info': {
        const updateInfo = await getUpdateInfo();
        port.postMessage({ type: 'update-info', data: updateInfo });
        break;
      }
      case 'check-for-updates': {
        const updateInfo = await checkForUpdates();
        port.postMessage({ type: 'update-info', data: updateInfo });
        break;
      }
      case 'add-to-queue': {
        await spotify.addToQueue(msg.uri, msg.deviceId);
        port.postMessage({ type: 'queue-added', data: { uri: msg.uri } });
        schedulePoll(300);
        break;
      }
      case 'search': {
        const results = await spotify.search(msg.query, msg.types, msg.limit);
        port.postMessage({ type: 'search-results', data: results, seq: msg.seq });
        break;
      }
      case 'get-liked-songs': {
        const liked = await spotify.getLikedSongs(msg.limit || 50, msg.offset || 0);
        broadcast({ type: 'liked-songs', data: liked });
        break;
      }
      case 'clear-analytics':
        await analytics.clearAnalytics();
        await notifs.resetSession();
        lastHistory = null;
        lastHistoryTime = 0;
        broadcast({ type: 'analytics-cleared' });
        break;
      case 'logout':
        await analytics.flush();
        await spotify.logout();
        await analytics.resetSession();
        analytics.invalidateCaches();
        await notifs.resetSession();
        clearWorkerCaches();
        await requireAuth();
        break;
    }
  } catch (err) {
    if (err.code === 'AUTH_REQUIRED') {
      await requireAuth(err);
      return;
    }
    if (err.code === 'INVALID_CLIENT') {
      connectionError = err.message;
      broadcast({ type: 'connection-error', data: connectionError });
      pollRequested = false;
      stopFastPolling();
      chrome.alarms.clear(ALARM_POLL);
    }

    let message;
    if (msg.action === 'get-playlist-tracks') {
      const error = err.status === 403 ? 'Spotify denied access to this playlist.'
        : err.status === 404 ? 'Playlist not found or not available in the API. Spotify editorial playlists are not supported.'
        : err.message;
      message = { type: 'playlist-tracks', data: { playlistId: msg.playlistId, contextUri: msg.contextUri, error } };
    } else if (msg.action === 'search') {
      message = { type: 'search-results', seq: msg.seq, error: err.message };
    } else if (msg.action === 'get-liked-songs' || msg.action === 'get-devices') {
      message = { type: msg.action === 'get-liked-songs' ? 'liked-songs' : 'devices', data: { error: err.message } };
    } else {
      message = { type: 'error', data: { message: err.message, code: err.code, status: err.status } };
    }

    try {
      port.postMessage(message);
    } catch (e) {
      console.error('[ShardTune BG] Error sending error message:', e.message);
    }
  }
}

// --- Keyboard Shortcuts ---

chrome.commands.onCommand.addListener(async command => {
  try {
    switch (command) {
      case 'toggle-playback': {
        const fresh = await spotify.getPlayerState();
        if (fresh?.is_playing) {
          await spotify.pause();
        } else {
          await spotify.play();
        }
        schedulePoll(300);
        break;
      }
      case 'next-track':
        await spotify.next();
        schedulePoll(500);
        break;
      case 'prev-track':
        await spotify.previous();
        schedulePoll(500);
        break;
    }
  } catch {}
});

// --- Startup ---

chrome.runtime.onInstalled.addListener(() => {
  analytics.invalidateCaches();
  notifs.loadSettings();
  startSlowPolling();
});

chrome.runtime.onStartup.addListener(() => {
  notifs.loadSettings();
  startSlowPolling();
});

// onInstalled/onStartup do NOT fire on a normal MV3 respawn, so ensure the
// durable fallback poll alarm exists on every worker spawn.
startSlowPolling();
