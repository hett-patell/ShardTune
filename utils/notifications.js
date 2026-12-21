import * as spotify from './spotify.js';
import * as buddylist from './buddylist.js';
import { getSession as getStoredSession, setSession as setStoredSession, removeSession } from './session-storage.js';

const FRIEND_POLL_MS = 180000;
const FOCUS_REMIND_MS = 3600000;
const RUNTIME_KEY = 'notificationSession';

let lastTrackId = null;
let lastFriendPoll = 0;
let knownFriendTracks = new Map();
let lastFocusRemindAt = 0;
let totalListenMs = 0;
let enabled = { friends: true, liked: true, focus: true };
let settingsPromise = null;
let runtimeReady = null;
const notificationTimers = new Map();

function loadRuntime() {
  if (!runtimeReady) {
    runtimeReady = getStoredSession(RUNTIME_KEY)
      .then(raw => {
        if (raw && typeof raw === 'object') {
          lastTrackId = typeof raw.lastTrackId === 'string' ? raw.lastTrackId : null;
          lastFriendPoll = Number.isFinite(raw.lastFriendPoll) ? raw.lastFriendPoll : 0;
          lastFocusRemindAt = Number.isFinite(raw.lastFocusRemindAt) ? raw.lastFocusRemindAt : 0;
          totalListenMs = Number.isFinite(raw.totalListenMs) ? raw.totalListenMs : 0;
          knownFriendTracks = new Map(
            Array.isArray(raw.knownFriendTracks)
              ? raw.knownFriendTracks.filter(entry =>
                Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string')
              : []
          );
        }
        return raw;
      })
      .catch(() => null);
  }
  return runtimeReady;
}

async function persistRuntime() {
  try {
    await setStoredSession(RUNTIME_KEY, {
      lastTrackId,
      lastFriendPoll,
      lastFocusRemindAt,
      totalListenMs,
      knownFriendTracks: [...knownFriendTracks.entries()]
    });
  } catch {}
}

export function loadSettings() {
  settingsPromise = (async () => {
    const stored = await chrome.storage.local.get('notifSettings');
    if (stored.notifSettings) enabled = { ...enabled, ...stored.notifSettings };
    return enabled;
  })();
  return settingsPromise;
}

// MV3 workers lose module state on eviction — guarantee settings are loaded
// from storage before any notification gate is evaluated, on every spawn.
function ensureSettings() {
  if (!settingsPromise) return loadSettings();
  return settingsPromise;
}

export async function saveSettings(settings) {
  await ensureSettings();   // merge into loaded values, never stale defaults
  enabled = { ...enabled, ...settings };
  await chrome.storage.local.set({ notifSettings: enabled });
  settingsPromise = Promise.resolve(enabled);
}

export function getSettings() {
  return { ...enabled };
}

export async function getSettingsAsync() {
  await ensureSettings();
  return { ...enabled };
}

export async function resetSession() {
  await loadRuntime();
  lastTrackId = null;
  lastFriendPoll = 0;
  knownFriendTracks = new Map();
  lastFocusRemindAt = 0;
  totalListenMs = 0;
  for (const timer of notificationTimers.values()) clearTimeout(timer);
  notificationTimers.clear();
  await removeSession(RUNTIME_KEY);
}

export async function onTrackChange(track) {
  await Promise.all([loadRuntime(), ensureSettings()]);
  if (!track?.id || track.id === lastTrackId) return;
  lastTrackId = track.id;
  await persistRuntime();

  if (!enabled.liked) return;

  try {
    const saved = await spotify.checkSavedTracks([track.id]);
    if (saved?.[0]) {
      notify('liked-song', 'Liked Song Playing', `${track.name} — ${track.artists?.map(a => a.name).join(', ') || ''}`, track.album?.images?.[1]?.url);
    }
  } catch {}
}

export async function onPollTick(isPlaying, listenMs, getFriendActivity = null) {
  await Promise.all([loadRuntime(), ensureSettings()]);
  totalListenMs = listenMs;

  if (isPlaying && enabled.focus) {
    checkFocusReminder();
  }

  if (enabled.friends) {
    await checkFriendActivity(getFriendActivity);
  }
  await persistRuntime();
}

function checkFocusReminder() {
  const hours = Math.floor(totalListenMs / FOCUS_REMIND_MS);
  if (hours < 1) return;

  const lastHour = Math.floor(lastFocusRemindAt / FOCUS_REMIND_MS);
  if (hours > lastHour) {
    lastFocusRemindAt = totalListenMs;
    const h = hours === 1 ? '1 hour' : `${hours} hours`;
    notify('focus-remind', 'Focus Reminder', `You've been listening for ${h}. Time for a break?`);
  }
}

async function checkFriendActivity(getFriendActivity) {
  const now = Date.now();
  if (now - lastFriendPoll < FRIEND_POLL_MS) return;
  lastFriendPoll = now;

  try {
    const fetchFriends = getFriendActivity || (() => buddylist.getFriendActivity({ allowMint: false }));
    const friends = await fetchFriends();

    for (const f of friends) {
      const key = f.user.uri || f.user.name;
      const prev = knownFriendTracks.get(key);
      const current = f.track.uri || f.track.name;

      if (prev && prev !== current) {
        notify(
          `friend-${key}`,
          `${f.user.name} is listening`,
          `${f.track.name}${f.track.artist ? ' — ' + f.track.artist : ''}`,
          f.track.image || f.user.image
        );
      }

      knownFriendTracks.set(key, current);
    }
  } catch {}
}

function notify(id, title, message, iconUrl) {
  const options = {
    type: 'basic',
    title,
    message,
    iconUrl: iconUrl || chrome.runtime.getURL('icons/icon-128.png'),
    silent: true
  };

  clearTimeout(notificationTimers.get(id));

  chrome.notifications.create(id, options, () => {
    if (chrome.runtime.lastError) return;
    const timer = setTimeout(() => {
      notificationTimers.delete(id);
      chrome.notifications.clear(id);
    }, 8000);
    notificationTimers.set(id, timer);
  });
}

// Kick off settings/runtime loading as soon as the worker spawns, so toggles
// the user turned off don't silently revert to defaults after idle eviction.
loadSettings();
loadRuntime();
