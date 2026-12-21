import * as spotify from './utils/spotify.js';
import * as analytics from './utils/analytics.js';
import * as storage from './utils/storage.js';
import * as notifs from './utils/notifications.js';
import { checkForUpdates, getUpdateInfo } from './utils/update.js';
import { getSession as getRuntimeSession, setSession as setRuntimeSession, removeSession as removeRuntimeSession } from './utils/session-storage.js';

const POLL_FAST = 5000;
const POLL_SLOW_MINUTES = 1;
const ALARM_POLL = 'shardtune-poll';
const ALARM_SLEEP = 'shardtune-sleep';
const SLEEP_KEYS = ['sleepTimer', 'sleepTimerId', 'sleepRetries'];
const MAX_SLEEP_RETRIES = 2;
const ALARM_API_RESUME = 'shardtune-rate-limit';
const ALARM_AUTH = 'shardtune-auth';

let ports = new Set();
let pollInterval = null;
let lastState = null;
let lastPlaylists = null; // cached playlists for new connections
let lastHistory = null;   // cached history for new connections
let lastHistoryTime = 0;  // timestamp of last history fetch
let pausedTicks = 0;      // consecutive ticks with no playback
let isAuthenticated = false;
let activeSessionId = null;
let polling = null;       // single-flight guard for poll()
let pollRequested = false;
let pollTimer = null;     // debounce timer for post-command refresh
let rateLimitedUntil = 0; // timestamp until which we should skip polling
let connectionError = null;
let playbackHold = null;
const pollingReady = storage.getAll(['playbackHold', 'quotaPaused']).then(({ playbackHold: hold, quotaPaused }) => {
  playbackHold = hold ?? (quotaPaused ? { type: 'quota-paused' } : null);
});
let authError = null;
const authErrorReady = getRuntimeSession('authError').then(value => {
  authError = typeof value === 'string' ? value : null;
}).catch(() => {});

const SESSION_ACTIONS = new Set([
  'play', 'pause', 'next', 'previous', 'seek', 'volume', 'shuffle', 'repeat', 'transfer',
  'get-devices', 'get-queue', 'get-profile', 'get-history',
  'get-artist-releases', 'check-saved', 'toggle-save', 'get-playlists', 'play-playlist', 'get-top-items',
  'get-playlist-tracks', 'add-to-queue', 'search', 'get-liked-songs', 'get-analytics', 'get-music-memory', 'get-sleep'
]);
let sessionRevision = 0;
let signingOut = false;
let activatingSession = false;
let controlQueue = Promise.resolve();
let controlRevision = 0;
let pendingControls = 0;
let sleepQueue = Promise.resolve();

// --- Port Management ---

async function initializePort(port) {
  const revision = sessionRevision;
  await pollingReady;
  const sessionId = await spotify.getSessionId();
  if (!ports.has(port) || signingOut || activatingSession || revision !== sessionRevision) return;

  if (!sessionId) {
    port.postMessage({ type: 'auth-required' });
  } else if (activeSessionId === sessionId || playbackHold) {
    port.postMessage({ type: 'auth-success', pollingPaused: Boolean(playbackHold) });
    if (playbackHold) port.postMessage(playbackHold);
    else if (lastState) port.postMessage({ type: 'state', data: lastState, controlsCurrent: !pendingControls });
    if (lastPlaylists) port.postMessage({ type: 'playlists', data: lastPlaylists });
    if (lastHistory) port.postMessage({ type: 'history', data: lastHistory });
  }

  if (sessionId && !playbackHold) startFastPolling();
  if (connectionError && !playbackHold) port.postMessage({ type: 'connection-error', data: connectionError });
  await authErrorReady;
  if (authError && ports.has(port) && revision === sessionRevision) port.postMessage({ type: 'auth-error', data: authError });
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

  port.onMessage.addListener(msg => handlePortMessage(msg, port).catch(console.error));
  initializePort(port).catch(console.error);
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
  stopFastPolling();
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
        await storage.remove(SLEEP_KEYS);
      }),
      clearPlaybackHold(),
      analytics.clearAnalytics(),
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
  if (signingOut || activatingSession || playbackHold) return;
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
  const revision = sessionRevision;
  pollingReady.then(async () => {
    const sessionId = await spotify.getSessionId();
    if (sessionId && revision === sessionRevision && !signingOut && !activatingSession && !playbackHold) {
      await chrome.alarms.create(ALARM_POLL, { periodInMinutes: POLL_SLOW_MINUTES });
    }
  }).catch(console.error);
}

async function clearPlaybackHold() {
  await pollingReady;
  playbackHold = null;
  await storage.remove(['playbackHold', 'quotaPaused']);
}

async function holdPlayback(message, sessionId) {
  const revision = sessionRevision;
  playbackHold = message;
  lastState = null;
  pollRequested = false;
  stopFastPolling();
  await Promise.all([
    storage.set('playbackHold', message),
    chrome.alarms.clear(ALARM_POLL),
    chrome.alarms.clear(ALARM_API_RESUME)
  ]);
  if (playbackHold !== message || revision !== sessionRevision) return;
  isAuthenticated = true;
  activeSessionId = sessionId;
  broadcast({ type: 'auth-success', pollingPaused: true });
  broadcast(message);
}

async function resumeAfterUserAction() {
  await pollingReady;
  if (playbackHold?.type === 'quota-paused' && await spotify.hasPlaybackQuotaCooldown()) {
    throw new Error('Spotify’s playback quota has not reset yet. Try again later.');
  }
  const wasHeld = Boolean(playbackHold);
  await clearPlaybackHold();
  if (wasHeld) broadcast({ type: 'quota-resumed' });
  startSlowPolling();
  if (ports.size > 0) startFastPolling();
  else await poll();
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
  const timer = await mutateSleep(() => storage.getAll(SLEEP_KEYS));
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
    const current = await storage.getAll(SLEEP_KEYS);
    if (revision !== sessionRevision || current.sleepTimer !== expiresAt || current.sleepTimerId !== timer.sleepTimerId) return;
    const retries = current.sleepRetries ?? 0;
    const transient = error instanceof TypeError || error?.status >= 500 || error?.code === 'RATE_LIMITED' || error?.code === 'NETWORK_ERROR';
    if (transient && retries < MAX_SLEEP_RETRIES) {
      await storage.set('sleepRetries', retries + 1);
      await chrome.alarms.create(ALARM_SLEEP, { when: Math.max(Date.now() + 60_000, error.retryAt || 0) });
      return;
    }
    await chrome.alarms.clear(ALARM_SLEEP);
    await storage.remove(SLEEP_KEYS);
    broadcast({ type: error ? 'sleep-cleared' : 'sleep-fired' });
    if (error) broadcast({ type: 'error', data: { message: `Sleep timer couldn't pause playback: ${error.message}` } });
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
    await pollingReady;
    if (playbackHold) return;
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
  await pollingReady;
  if (playbackHold) {
    stopFastPolling();
    return;
  }
  if (signingOut || activatingSession || Date.now() < rateLimitedUntil) return;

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
          notifs.onTrackChange(state.item, sessionId).catch(() => {});
        }
      }
    }

    const session = analytics.getSession();

    if (state) {
      notifs.onPollTick(state.is_playing, session.totalListenMs).catch(() => {});
    }

    if (!state || !state.item) {
      const devData = await spotify.getDevices(sessionId).catch(error => {
        if (['AUTH_REQUIRED', 'STALE_SESSION', 'INVALID_CLIENT'].includes(error.code)) throw error;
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

    if (err.code === 'QUOTA_EXCEEDED' || err.status === 403) {
      await holdPlayback(err.status === 403
        ? { type: 'playback-blocked', data: 'Spotify denied playback access. Check your app’s allowlist and playback permissions, then retry.' }
        : { type: 'quota-paused', data: err.message }, sessionId);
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
  activatingSession = true;
  clearWorkerCaches();
  try {
    await Promise.all([analytics.clearAnalytics(), notifs.resetSession(), clearPlaybackHold(), clearAuthError()]);
  } finally {
    activatingSession = false;
  }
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

// --- Port Message Handling ---

async function handlePortMessage(msg, port) {
  const revision = sessionRevision;
  if (signingOut) return;
  const isSessionAction = SESSION_ACTIONS.has(msg.action);
  if (activatingSession && isSessionAction) return;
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
            await storage.setAll({ sleepTimer: expiresAt, sleepTimerId: crypto.randomUUID(), sleepRetries: 0 });
            await chrome.alarms.create(ALARM_SLEEP, { when: expiresAt });
            broadcast({ type: 'sleep-set', data: { expiresAt } });
          } else {
            await chrome.alarms.clear(ALARM_SLEEP);
            await storage.remove(SLEEP_KEYS);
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
      case 'get-artist-releases': {
        const data = await spotify.getArtistReleases(msg.artistId, msg.offset, requestSession);
        if (!(await sessionCurrent())) return;
        port.postMessage({ type: 'artist-releases', artistId: msg.artistId, offset: msg.offset, seq: msg.seq, data });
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
    } else if (msg.action === 'get-artist-releases') {
      message = { type: 'artist-releases', artistId: msg.artistId, offset: msg.offset, seq: msg.seq,
        error: err.status === 404 ? 'This artist is no longer available on Spotify.' : err.message };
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
  storage.remove(['shardtune_web_token', 'shardtune_web_token_ts']).catch(console.error);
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
