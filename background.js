import * as spotify from './utils/spotify.js';
import * as analytics from './utils/analytics.js';
import * as storage from './utils/storage.js';
import * as buddylist from './utils/buddylist.js';
import * as notifs from './utils/notifications.js';
import { checkForUpdates, getUpdateInfo } from './utils/update.js';
import { getSession as getRuntimeSession, setSession as setRuntimeSession, removeSession as removeRuntimeSession } from './utils/session-storage.js';

const POLL_FAST = 5000;
const POLL_SLOW_MINUTES = 1;
const ALARM_POLL = 'shardtune-poll';
const ALARM_SLEEP = 'shardtune-sleep';
const ALARM_API_RESUME = 'shardtune-rate-limit';
const ALARM_AUTH = 'shardtune-auth';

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
let activeSessionId = null;
let polling = null;       // single-flight guard for poll()
let pollRequested = false;
let pollTimer = null;     // debounce timer for post-command refresh
let rateLimitedUntil = 0; // timestamp until which we should skip polling
let connectionError = null;
let quotaPaused = false;
let quotaStateReady = false;
const quotaStateReadyPromise = storage.get('quotaPaused').then(value => {
  quotaPaused = value === true;
  quotaStateReady = true;
}).catch(() => { quotaStateReady = true; });
let authError = null;
const authErrorReady = getRuntimeSession('authError').then(value => {
  authError = typeof value === 'string' ? value : null;
}).catch(() => {});

const SESSION_ACTIONS = new Set([
  'play', 'pause', 'next', 'previous', 'seek', 'volume', 'shuffle', 'repeat', 'transfer',
  'get-devices', 'get-queue', 'get-profile', 'get-history', 'get-friends', 'get-vibe-sync',
  'check-saved', 'toggle-save', 'get-playlists', 'play-playlist', 'get-top-items',
  'get-playlist-tracks', 'add-to-queue', 'search', 'get-liked-songs', 'get-analytics', 'get-music-memory', 'get-sleep'
]);
let sessionRevision = 0;
let signingOut = false;
let controlQueue = Promise.resolve();
let controlRevision = 0;
let pendingControls = 0;
let sleepQueue = Promise.resolve();

// --- Port Management ---

async function sendCachedState(port) {
  const revision = sessionRevision;
  if (!isAuthenticated || !(await spotify.isSessionCurrent(activeSessionId)) || revision !== sessionRevision) return;
  port.postMessage({ type: 'auth-success' });
  if (lastState) port.postMessage({ type: 'state', data: lastState, controlsCurrent: !pendingControls });
  if (lastPlaylists) port.postMessage({ type: 'playlists', data: lastPlaylists });
  if (lastHistory) port.postMessage({ type: 'history', data: lastHistory });
}

chrome.runtime.onConnect.addListener(port => {
  ports.add(port);
  port.onDisconnect.addListener(() => {
    ports.delete(port);
    if (ports.size === 0) {
      stopFastPolling();
      startSlowPolling();
    }
  });

  quotaStateReadyPromise.then(() => {
    if (quotaPaused) port.postMessage({ type: 'quota-paused' });
    else if (ports.size > 0) startFastPolling();
  }).catch(() => {});
  // The slow alarm is left running as a durable fallback that survives
  // service-worker eviction; single-flight poll() collapses any overlap.

  sendCachedState(port).catch(() => {});
  authErrorReady.then(() => {
    if (authError) {
      try { port.postMessage({ type: 'auth-error', data: authError }); } catch {}
    }
  }).catch(() => {});
  if (connectionError) port.postMessage({ type: 'connection-error', data: connectionError });

  port.onMessage.addListener(msg => handlePortMessage(msg, port).catch(console.error));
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
  friendsInFlight = null;
  connectionError = null;
  activeSessionId = null;
}

async function setAuthError(message) {
  authError = message;
  await setRuntimeSession('authError', message);
}

async function clearAuthError() {
  authError = null;
  await removeRuntimeSession('authError');
}

async function requireAuth(error, expectedSession) {
  if (signingOut) return;
  signingOut = true;
  const revision = ++sessionRevision;
  const cancel = expectedSession === undefined ? spotify.cancelPendingAuth() : null;
  const logout = spotify.logout(expectedSession);
  isAuthenticated = false;
  pollRequested = false;
  rateLimitedUntil = 0;
  pausedTicks = 0;
  quotaPaused = false;
  stopFastPolling();
  analytics.invalidateCaches();
  clearWorkerCaches();
  clearTimeout(pollTimer);
  try {
    if (!(await logout)) return;
    await Promise.all([
      cancel,
      cancel && chrome.alarms.clear(ALARM_AUTH),
      chrome.alarms.clear(ALARM_POLL),
      chrome.alarms.clear(ALARM_API_RESUME),
      mutateSleep(async () => {
        await chrome.alarms.clear(ALARM_SLEEP);
        await storage.remove(['sleepTimer', 'sleepTimerId']);
      }),
      storage.remove('quotaPaused'),
      analytics.resetSession(),
      notifs.resetSession()
    ]);
    if (revision === sessionRevision) broadcast({ type: 'auth-required', data: error?.status ? error.message : undefined });
  } finally {
    signingOut = false;
  }
}

function collectApiError(errors, label) {
  return error => {
    if (['AUTH_REQUIRED', 'STALE_SESSION', 'QUOTA_EXCEEDED', 'INVALID_CLIENT'].includes(error.code)) throw error;
    errors.push(`${label}: ${error.message}`);
    return null;
  };
}

// --- Polling ---

function startFastPolling() {
  if (signingOut || quotaPaused) return;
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
  if (signingOut) return;
  if (quotaStateReady) {
    if (quotaPaused) return;
    chrome.alarms.create(ALARM_POLL, { periodInMinutes: POLL_SLOW_MINUTES });
    return;
  }
  quotaStateReadyPromise.then(() => {
    if (!quotaPaused) chrome.alarms.create(ALARM_POLL, { periodInMinutes: POLL_SLOW_MINUTES });
  });
}

async function clearQuotaPause() {
  await quotaStateReadyPromise;
  quotaPaused = false;
  await storage.remove('quotaPaused');
  await chrome.alarms.clear(ALARM_API_RESUME);
}

async function pausePollingForQuota() {
  await quotaStateReadyPromise;
  quotaPaused = true;
  broadcast({ type: 'quota-paused' });
  pollRequested = false;
  stopFastPolling();
  await storage.set('quotaPaused', true);
  await Promise.all([chrome.alarms.clear(ALARM_POLL), chrome.alarms.clear(ALARM_API_RESUME)]);
}

async function resumeAfterUserAction() {
  await quotaStateReadyPromise;
  if (!quotaPaused) return;
  if (await spotify.hasQuotaCooldown()) throw new Error('Spotify’s quota has not reset yet. Try again later.');
  quotaPaused = false;
  await storage.remove('quotaPaused');
  await chrome.alarms.clear(ALARM_API_RESUME);
  broadcast({ type: 'quota-resumed' });
  startSlowPolling();
  if (ports.size > 0) startFastPolling();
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

function enqueueControl(task) {
  const result = controlQueue.then(task, task);
  controlQueue = result.catch(() => {});
  return result;
}

// Debounced refresh after a transport command — coalesces bursts (e.g. a
// volume drag) into a single trailing poll.
function schedulePoll(delay = 400) {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => { pollTimer = null; poll(); }, delay);
}

function mutateSleep(task) {
  const result = sleepQueue.then(task);
  sleepQueue = result.catch(() => {});
  return result;
}

async function handleSleepAlarm(alarm) {
  const revision = sessionRevision;
  const sessionId = await spotify.getSessionId();
  const timer = await mutateSleep(() => storage.getAll(['sleepTimer', 'sleepTimerId']));
  const expiresAt = timer.sleepTimer;
  if (signingOut || revision !== sessionRevision || !expiresAt ||
      expiresAt > Math.min(Date.now(), alarm.scheduledTime)) return;

  let error;
  try {
    await spotify.pause(sessionId);
  } catch (err) {
    if (revision !== sessionRevision || err.code === 'STALE_SESSION') return;
    if (err.code === 'AUTH_REQUIRED') return requireAuth(err, sessionId);
    error = err;
  }

  await mutateSleep(async () => {
    const current = await storage.getAll(['sleepTimer', 'sleepTimerId']);
    if (revision !== sessionRevision || current.sleepTimer !== expiresAt || current.sleepTimerId !== timer.sleepTimerId) return;
    if (error) {
      const when = Math.max(Date.now() + 60_000, error.retryAt || 0);
      await chrome.alarms.create(ALARM_SLEEP, { when });
      broadcast({ type: 'error', data: { message: `Sleep timer couldn't pause playback: ${error.message}` } });
    } else {
      await storage.remove(['sleepTimer', 'sleepTimerId']);
      broadcast({ type: 'sleep-fired' });
    }
  });
}

async function handleAlarm(alarm) {
  if (alarm.name === ALARM_POLL) {
    await poll();
  }
  if (alarm.name === ALARM_SLEEP) {
    await handleSleepAlarm(alarm);
  }
  if (alarm.name === ALARM_API_RESUME) {
    await quotaStateReadyPromise;
    if (quotaPaused) return;
    rateLimitedUntil = 0;
    if (ports.size > 0) startFastPolling();
    startSlowPolling();
  }
  if (alarm.name === ALARM_AUTH) {
    const error = await spotify.expirePendingAuth();
    if (error) {
      await setAuthError(error.message);
      broadcast({ type: 'auth-error', data: error.message });
    }
  }
}

chrome.alarms.onAlarm.addListener(alarm => handleAlarm(alarm).catch(console.error));

async function doPoll() {
  await quotaStateReadyPromise;
  if (quotaPaused) {
    stopFastPolling();
    return;
  }
  if (signingOut || Date.now() < rateLimitedUntil) return;

  const revision = sessionRevision;
  const controlsAtStart = controlRevision;
  const sessionId = await spotify.getSessionId();
  const stillActive = async () => await spotify.isSessionCurrent(sessionId) && revision === sessionRevision;
  try {
    if (revision !== sessionRevision) return;
    if (!sessionId && !isAuthenticated) {
      stopFastPolling();
      return;
    }
    const state = await spotify.getPlayerState(sessionId);
    if (!(await stillActive())) return;
    lastState = state;
    connectionError = null;

    if (!isAuthenticated || activeSessionId !== sessionId) {
      isAuthenticated = true;
      activeSessionId = sessionId;
      startSlowPolling();
      broadcast({ type: 'auth-success' });
    }

    const { trackChanged } = await analytics.processPlayerState(state);
    if (!(await stillActive())) return;

    if (state) {
      if (state.is_playing) {
        // Streak is idempotent per day — safe to call each tick while playing.
        await analytics.updateStreak();
        if (!(await stillActive())) return;
        // Peak hours / music memory count "plays" — increment once per track,
        // not per poll tick, so they don't skew with poll frequency.
        if (trackChanged && state.item) {
          await analytics.updateTrackAnalytics(analytics.energyProxy(state.item)).catch(() => {});
          if (!(await stillActive())) return;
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
      const devData = await spotify.getDevices(sessionId).catch(error => {
        if (['AUTH_REQUIRED', 'STALE_SESSION', 'QUOTA_EXCEEDED', 'INVALID_CLIENT'].includes(error.code)) throw error;
        return { error: error.message };
      });
      if (!(await stillActive())) return;
      const devices = devData?.devices?.filter(d => !d.is_restricted) || [];
      broadcast({ type: 'devices', data: devData });
      broadcast({ type: 'state', data: state, devices, controlsCurrent: !pendingControls && controlsAtStart === controlRevision });
    } else {
      if (!(await stillActive())) return;
      broadcast({ type: 'state', data: state, controlsCurrent: !pendingControls && controlsAtStart === controlRevision });
    }

    const streak = await analytics.getStreak();
    if (!(await stillActive())) return;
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
    if (revision !== sessionRevision || err.code === 'STALE_SESSION') return;
    if (err.code === 'AUTH_REQUIRED') {
      await requireAuth(err, sessionId);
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

    if (err.code === 'QUOTA_EXCEEDED') {
      await pausePollingForQuota();
      connectionError = err.message;
      broadcast({ type: 'connection-error', data: connectionError });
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

async function activateAuthenticatedSession(sessionId) {
  if (signingOut || !(await spotify.isSessionCurrent(sessionId)) || signingOut) return;
  const revision = ++sessionRevision;
  clearWorkerCaches();
  analytics.invalidateCaches();
  await analytics.resetSession();
  await notifs.resetSession();
  await clearQuotaPause();
  await clearAuthError();
  if (!(await spotify.isSessionCurrent(sessionId)) || revision !== sessionRevision) return;
  isAuthenticated = true;
  activeSessionId = sessionId;
  connectionError = null;
  rateLimitedUntil = 0;
  pollRequested = false;
  pausedTicks = 0;
  broadcast({ type: 'auth-success' });
  startSlowPolling();
  if (ports.size > 0) startFastPolling();
  else await poll();
}

async function handleAuthNavigation(details) {
  const result = await spotify.handleAuthNavigation(details);
  if (!result?.handled) return;
  if (result.sessionId) {
    await activateAuthenticatedSession(result.sessionId);
  } else {
    const message = result.error?.message || 'Authentication failed';
    await setAuthError(message);
    broadcast({ type: 'auth-error', data: message });
  }
}

async function handleAuthTabRemoved(tabId) {
  const error = await spotify.handleAuthTabRemoved(tabId);
  if (!error) return;
  await setAuthError(error.message);
  broadcast({ type: 'auth-error', data: error.message });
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
  const request = buddylist.getFriendActivity({ allowMint })
    .then(data => {
      if (friendsInFlight === request) {
        friendsCache = data;
        friendsCacheTime = Date.now();
      }
      return data;
    })
    .finally(() => { if (friendsInFlight === request) friendsInFlight = null; });
  friendsInFlight = request;
  return request;
}

// --- Port Message Handling ---

async function handlePortMessage(msg, port) {
  const revision = sessionRevision;
  if (signingOut) return;
  const isSessionAction = SESSION_ACTIONS.has(msg.action);
  const requestSession = isSessionAction ? await spotify.getSessionId() : null;
  const sessionCurrent = async () => !isSessionAction ||
    (await spotify.isSessionCurrent(requestSession) && revision === sessionRevision);
  try {
    if (revision !== sessionRevision) return;
    switch (msg.action) {
      case 'check-client-id': {
        const has = await spotify.hasClientId();
        port.postMessage({ type: 'client-id-status', data: has });
        break;
      }
      case 'set-client-id': {
        if (msg.clientId !== await storage.get('client_id')) {
          await requireAuth();
          await spotify.setClientId(msg.clientId);
        }
        await clearAuthError();
        port.postMessage({ type: 'client-id-saved' });
        break;
      }
      case 'authenticate': {
        try {
          await clearAuthError();
          const flow = await spotify.startAuthentication();
          chrome.alarms.create(ALARM_AUTH, { when: flow.expiresAt + 1000 });
        } catch (err) {
          const message = err.message || 'Authentication failed';
          await setAuthError(message);
          port.postMessage({ type: 'auth-error', data: message });
        }
        break;
      }
      case 'resume-polling':
        await resumeAfterUserAction();
        break;
      case 'play':
        await spotify.play(msg.deviceId, msg.uris, msg.contextUri, msg.offset, requestSession);
        schedulePoll(300);
        break;
      case 'pause':
        await spotify.pause(requestSession);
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
      case 'repeat': {
        controlRevision++;
        pendingControls++;
        try {
          await enqueueControl(() => msg.action === 'shuffle'
            ? spotify.setShuffle(msg.state, requestSession)
            : spotify.setRepeat(msg.mode, requestSession));
        } finally {
          pendingControls--;
          if (await sessionCurrent()) {
            port.postMessage({ type: 'control-settled', action: msg.action, seq: msg.seq });
            schedulePoll(300);
          }
        }
        break;
      }
      case 'transfer':
        await spotify.transferPlayback(msg.deviceId);
        schedulePoll(500);
        break;
      case 'get-devices': {
        const data = await spotify.getDevices();
        if (!(await sessionCurrent())) return;
        const devices = (data?.devices || []).filter(d => !d.is_restricted);
        broadcast({ type: 'devices', data: data ? { ...data, devices } : { devices: [] } });
        break;
      }
      case 'get-queue': {
        const queue = await spotify.getQueue();
        if (!(await sessionCurrent())) return;
        broadcast({ type: 'queue', data: queue });
        break;
      }
      case 'get-profile': {
        const profile = await spotify.getUserProfile();
        if (!(await sessionCurrent())) return;
        broadcast({ type: 'profile', data: profile });
        break;
      }
      case 'get-analytics': {
        await analytics.ensureReady();
        const session = analytics.getSession();
        const streak = await analytics.getStreak();
        const peakHours = await analytics.getPeakHours();
        if (!(await sessionCurrent())) return;
        broadcast({ type: 'analytics', data: { session, streak, peakHours } });
        break;
      }
      case 'get-history': {
        // Use cache if available and fresh (5 minutes), unless forced.
        if (!msg.force && lastHistory && Date.now() - lastHistoryTime < 300000) {
          if (!(await sessionCurrent())) return;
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
        if (!(await sessionCurrent())) return;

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
        if (!(await sessionCurrent())) return;
        if (!errors.length) {
          lastHistory = data;
          lastHistoryTime = Date.now();
        }
        broadcast({ type: 'history', data });
        break;
      }
      case 'set-sleep':
        await mutateSleep(async () => {
          if (revision !== sessionRevision) return;
          const minutes = Number(msg.minutes);
          if (minutes > 0) {
            const expiresAt = Date.now() + minutes * 60_000;
            await storage.setAll({ sleepTimer: expiresAt, sleepTimerId: crypto.randomUUID() });
            await chrome.alarms.create(ALARM_SLEEP, { when: expiresAt });
            broadcast({ type: 'sleep-set', data: { expiresAt } });
          } else {
            await chrome.alarms.clear(ALARM_SLEEP);
            await storage.remove(['sleepTimer', 'sleepTimerId']);
            broadcast({ type: 'sleep-cleared' });
          }
        });
        break;
      case 'get-sleep': {
        const expiresAt = await storage.get('sleepTimer');
        if (!(await sessionCurrent())) return;
        port.postMessage({ type: 'sleep-status', data: { expiresAt } });
        break;
      }
      case 'get-friends': {
        try {
          const friends = await getFriendsCached({ force: msg.force });
          if (!(await sessionCurrent())) return;
          broadcast({ type: 'friends', data: { friends } });
        } catch (e) {
          if (['AUTH_REQUIRED', 'STALE_SESSION', 'QUOTA_EXCEEDED', 'INVALID_CLIENT'].includes(e.code)) throw e;
          if (!(await sessionCurrent())) return;
          broadcast({ type: 'friends', data: { friends: [], error: e.message } });
        }
        break;
      }
      case 'get-vibe-sync': {
        try {
          const friends = await getFriendsCached({ force: msg.force });
          if (!(await sessionCurrent())) return;
          const myTrack = lastState?.item;
          const myEnergy = myTrack ? analytics.energyProxy(myTrack) : null;
          const myArtist = myTrack?.artists?.[0]?.name?.toLowerCase() || '';
          const myHour = new Date().getHours();

          const trackIds = [...new Set(friends
            .map(f => f.track.uri?.split(':').pop())
            .filter(Boolean))];

          const trackMap = new Map();
          if (trackIds.length) {
            const data = await spotify.getTracks(trackIds, requestSession).catch(error => {
              if (['AUTH_REQUIRED', 'STALE_SESSION', 'QUOTA_EXCEEDED', 'INVALID_CLIENT'].includes(error.code)) throw error;
              return null;
            });
            data?.tracks?.forEach((track, i) => {
              if (track) trackMap.set(trackIds[i], track);
            });
          }
          if (!(await sessionCurrent())) return;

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
          if (['AUTH_REQUIRED', 'STALE_SESSION', 'QUOTA_EXCEEDED', 'INVALID_CLIENT'].includes(e.code)) throw e;
          if (!(await sessionCurrent())) return;
          broadcast({ type: 'vibe-sync', data: { myEnergy: null, friends: [], error: e.message } });
        }
        break;
      }
      case 'get-music-memory': {
        const mem = await analytics.getMusicMemory();
        if (!(await sessionCurrent())) return;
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
        if (!(await sessionCurrent())) return;
        broadcast({ type: 'saved-status', data: { trackId: msg.trackId, saved: result?.[0] || false } });
        break;
      }
      case 'toggle-save': {
        if (msg.saved) {
          await spotify.removeTrack(msg.trackId);
        } else {
          await spotify.saveTrack(msg.trackId);
        }
        if (!(await sessionCurrent())) return;
        broadcast({ type: 'saved-status', data: { trackId: msg.trackId, saved: !msg.saved, toggled: true } });
        break;
      }
      case 'get-playlists': {
        const playlists = await spotify.getUserPlaylists(msg.limit || 50);
        if (!(await sessionCurrent())) return;
        // Store for new connections
        lastPlaylists = playlists;
        // Use broadcast to ensure popup receives it even if port reconnects
        broadcast({ type: 'playlists', data: playlists });
        break;
      }
      case 'play-playlist': {
        await spotify.play(msg.deviceId, undefined, msg.contextUri, undefined, requestSession);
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
        if (!(await sessionCurrent())) return;
        port.postMessage({
          type: 'top-items',
          data: { range, topArtists: artists?.items || [], topTracks: tracks?.items || [], errors }
        });
        break;
      }
      case 'get-playlist-tracks': {
        const items = await spotify.getPlaylistItems(msg.playlistId, msg.limit);
        if (!(await sessionCurrent())) return;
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
        if (!(await sessionCurrent())) return;
        port.postMessage({ type: 'queue-added', data: { uri: msg.uri } });
        schedulePoll(300);
        break;
      }
      case 'search': {
        const results = await spotify.search(msg.query, msg.types, msg.limit);
        if (!(await sessionCurrent())) return;
        port.postMessage({ type: 'search-results', data: results, seq: msg.seq });
        break;
      }
      case 'get-liked-songs': {
        const liked = await spotify.getLikedSongs(msg.limit || 50, msg.offset || 0);
        if (!(await sessionCurrent())) return;
        broadcast({ type: 'liked-songs', data: liked });
        break;
      }
      case 'clear-analytics':
        await analytics.clearAnalytics();
        await notifs.resetSession();
        if (revision !== sessionRevision) return;
        lastHistory = null;
        lastHistoryTime = 0;
        broadcast({ type: 'analytics-cleared' });
        break;
      case 'logout':
        await requireAuth();
        break;
    }
  } catch (err) {
    if (revision !== sessionRevision || err.code === 'STALE_SESSION') return;
    if (err.code === 'AUTH_REQUIRED') {
      await requireAuth(err, requestSession);
      return;
    }
    if (!(await sessionCurrent())) return;
    if (err.code === 'QUOTA_EXCEEDED') {
      await pausePollingForQuota();
      connectionError = err.message;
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
    const sessionId = await spotify.getSessionId();
    if (!sessionId) return;
    switch (command) {
      case 'toggle-playback': {
        const fresh = await spotify.getPlayerState(sessionId);
        if (fresh?.is_playing) {
          await spotify.pause(sessionId);
        } else {
          await spotify.play(undefined, undefined, undefined, undefined, sessionId);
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

// Registered synchronously at module load so Chrome can wake a suspended
// service worker for OAuth redirects and cancel the pending flow if the tab
// is closed.
chrome.webNavigation.onBeforeNavigate.addListener(details => {
  handleAuthNavigation(details).catch(console.error);
}, { url: [{ urlPrefix: spotify.getRedirectURL() }] });
chrome.tabs.onRemoved.addListener(tabId => {
  handleAuthTabRemoved(tabId).catch(() => {});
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
