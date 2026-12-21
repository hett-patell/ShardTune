import * as spotify from './spotify.js';
import { getSession as getStoredSession, setSession as setStoredSession, removeSession } from './session-storage.js';

const FOCUS_REMIND_MS = 3600000;
const RUNTIME_KEY = 'notificationSession';

let lastTrackId = null;
let revision = 0;
let lastFocusRemindAt = 0;
let totalListenMs = 0;
let enabled = { liked: true, focus: true };
let settingsPromise = null;
let runtimeReady = null;
const notificationTimers = new Map();

function loadRuntime() {
  if (!runtimeReady) {
    runtimeReady = getStoredSession(RUNTIME_KEY)
      .then(raw => {
        if (raw && typeof raw === 'object') {
          lastTrackId = typeof raw.lastTrackId === 'string' ? raw.lastTrackId : null;
          lastFocusRemindAt = Number.isFinite(raw.lastFocusRemindAt) ? raw.lastFocusRemindAt : 0;
          totalListenMs = Number.isFinite(raw.totalListenMs) ? raw.totalListenMs : 0;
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
      lastFocusRemindAt,
      totalListenMs
    });
  } catch {}
}

export function loadSettings() {
  settingsPromise = (async () => {
    const stored = await chrome.storage.local.get('notifSettings');
    if (stored.notifSettings) {
      const { liked, focus, friends } = stored.notifSettings;
      enabled = { liked: liked ?? true, focus: focus ?? true };
      if (friends !== undefined) await chrome.storage.local.set({ notifSettings: enabled });
    }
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
  enabled = { liked: settings.liked ?? enabled.liked, focus: settings.focus ?? enabled.focus };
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
  revision++;
  await loadRuntime();
  lastTrackId = null;
  lastFocusRemindAt = 0;
  totalListenMs = 0;
  for (const timer of notificationTimers.values()) clearTimeout(timer);
  notificationTimers.clear();
  await removeSession(RUNTIME_KEY);
}

export async function onTrackChange(track, sessionId) {
  const started = revision;
  await Promise.all([loadRuntime(), ensureSettings()]);
  if (started !== revision || !track?.id || track.id === lastTrackId) return;
  lastTrackId = track.id;
  await persistRuntime();

  if (started !== revision || !enabled.liked) return;

  try {
    const saved = await spotify.checkSavedTracks([track.id], sessionId);
    if (started === revision && saved?.[0]) {
      notify('liked-song', 'Liked Song Playing', `${track.name} — ${track.artists?.map(a => a.name).join(', ') || ''}`, track.album?.images?.[1]?.url);
    }
  } catch {}
}

export async function onPollTick(isPlaying, listenMs) {
  const started = revision;
  await Promise.all([loadRuntime(), ensureSettings()]);
  if (started !== revision) return;
  totalListenMs = listenMs;

  if (isPlaying && enabled.focus) {
    checkFocusReminder();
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
