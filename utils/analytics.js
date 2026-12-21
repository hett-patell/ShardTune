import * as storage from './storage.js';
import { getSession as getStoredSession, setSession as setStoredSession, removeSession } from './session-storage.js';

const SESSION_KEY = 'analyticsSession';
let session = createSession();
let sessionReady = null;
let analyticsQueue = Promise.resolve();

function enqueue(task) {
  const result = analyticsQueue.then(task, task);
  analyticsQueue = result.catch(() => {});
  return result;
}

let peakHoursCache = null;
let musicMemoryCache = null;
let streakCache = null;

function createSession() {
  return {
    sessionStart: Date.now(),
    totalListenMs: 0,
    trackChanges: 0,
    skips: 0,
    artists: new Set(),
    history: [],
    energyHistory: [],
    lastTrackId: null,
    lastPollTime: null,
    previousIsPlaying: false,
    currentTrackStart: null,
    currentTrackListened: 0
  };
}

function serializeSession(value) {
  return {
    ...value,
    artists: [...value.artists]
  };
}

function hydrateSession(raw) {
  const base = createSession();
  if (!raw || typeof raw !== 'object') return base;
  const number = value => typeof value === 'number' && Number.isFinite(value) ? value : 0;

  return {
    ...base,
    sessionStart: Number.isFinite(raw.sessionStart) ? raw.sessionStart : base.sessionStart,
    totalListenMs: Math.max(0, number(raw.totalListenMs)),
    trackChanges: Math.max(0, number(raw.trackChanges)),
    skips: Math.max(0, number(raw.skips)),
    artists: new Set(Array.isArray(raw.artists) ? raw.artists.filter(name => typeof name === 'string') : []),
    history: Array.isArray(raw.history) ? raw.history.slice(-20) : [],
    energyHistory: Array.isArray(raw.energyHistory) ? raw.energyHistory.slice(-20) : [],
    lastTrackId: typeof raw.lastTrackId === 'string' ? raw.lastTrackId : null,
    lastPollTime: Number.isFinite(raw.lastPollTime) ? raw.lastPollTime : null,
    previousIsPlaying: Boolean(raw.previousIsPlaying),
    currentTrackStart: Number.isFinite(raw.currentTrackStart) ? raw.currentTrackStart : null,
    currentTrackListened: Math.max(0, number(raw.currentTrackListened))
  };
}

function loadSession() {
  if (!sessionReady) {
    sessionReady = getStoredSession(SESSION_KEY)
      .then(raw => {
        if (raw) session = hydrateSession(raw);
        return session;
      })
      .catch(() => session);
  }
  return sessionReady;
}

async function persistSession() {
  try {
    await setStoredSession(SESSION_KEY, serializeSession(session));
  } catch {}
}

export function ensureReady() {
  return loadSession();
}

export function resetSession() {
  return enqueue(async () => {
    await loadSession();
    session = createSession();
    await removeSession(SESSION_KEY);
  });
}

export function clearAnalytics() {
  return enqueue(async () => {
    await loadSession();
    peakHoursCache = null;
    musicMemoryCache = null;
    streakCache = null;
    await storage.remove(['peakHours', 'musicMemory', 'streak']);
    session = createSession();
    await removeSession(SESSION_KEY);
  });
}

export function getSession() {
  // Return copies so callers get a stable snapshot (the background keeps
  // mutating the live arrays via push/shift).
  const history = session.history.map(h => ({ ...h }));
  // Reflect the in-flight (currently playing) track's listen time, which is
  // otherwise only written into history when the NEXT track starts.
  const current = history[history.length - 1];
  if (current && !current.finalized) {
    current.listenedMs = session.currentTrackListened;
    current.skipped = current.durationMs > 0
      ? current.listenedMs / current.durationMs < 0.8
      : false;
  }
  return {
    sessionStart: session.sessionStart,
    totalListenMs: session.totalListenMs,
    trackChanges: session.trackChanges,
    skips: session.skips,
    artistCount: session.artists.size,
    artists: [...session.artists],
    history,
    energyHistory: session.energyHistory.map(e => ({ ...e }))
  };
}

export function energyProxy(track) {
  // A metadata heuristic, not an audio measurement: shorter tracks score higher.
  const durationScore = Number.isFinite(track.duration_ms) ? 85 - track.duration_ms / 7000 : 50;
  return Math.min(100, Math.max(15, durationScore + (track.explicit ? 8 : 0)));
}

export function processPlayerState(state) {
  return enqueue(async () => {
    await loadSession();
    const now = Date.now();

    if (!state || !state.item) {
      session.previousIsPlaying = false;
      session.lastPollTime = now;
      await persistSession();
      return { trackChanged: false };
    }

    const track = state.item;
    const isPlaying = Boolean(state.is_playing);
    let trackChanged = false;

    if (isPlaying && session.previousIsPlaying && session.lastPollTime) {
      const elapsed = now - session.lastPollTime;
      if (elapsed > 0) {
        // Cap a single tick at ~65s so the 60s background poll still accrues
        // listen time, while a laptop sleep/wake gap can't over-count.
        const add = Math.min(elapsed, 65000);
        session.totalListenMs += add;
        session.currentTrackListened += add;
      }
    }

    if (track.id !== session.lastTrackId) {
      trackChanged = true;
      if (session.lastTrackId !== null) {
        session.trackChanges++;
        finalizeTrack(track);
      } else {
        // First track of the session — push its live entry now so it appears
        // immediately (finalizeTrack only runs on a subsequent track change).
        pushHistoryEntry(track);
      }

      session.lastTrackId = track.id;
      session.currentTrackStart = now;
      session.currentTrackListened = 0;

      track.artists?.forEach(a => session.artists.add(a.name));

      const energy = energyProxy(track);
      const lastEnergy = session.energyHistory[session.energyHistory.length - 1];
      if (!lastEnergy || lastEnergy.trackId !== track.id) {
        session.energyHistory.push({
          label: track.name?.substring(0, 20) || 'Unknown',
          value: Math.round(energy),
          trackId: track.id
        });
        if (session.energyHistory.length > 20) {
          session.energyHistory.shift();
        }
      }
    }

    session.lastPollTime = now;
    session.previousIsPlaying = isPlaying;
    await persistSession();
    return { trackChanged };
  });
}

function pushHistoryEntry(track) {
  const artists = track.artists?.map(a => a.name).join(', ') || 'Unknown';
  session.history.push({
    id: track.id,
    name: track.name,
    artist: artists,
    album: track.album?.name || '',
    artUrl: track.album?.images?.[0]?.url || '',
    startedAt: Date.now(),
    durationMs: track.duration_ms || 0,
    listenedMs: 0,
    skipped: false,
    finalized: false
  });

  if (session.history.length > 20) {
    session.history.shift();
  }
}

function finalizeTrack(newTrack) {
  const lastEntry = session.history[session.history.length - 1];
  if (lastEntry && !lastEntry.finalized) {
    lastEntry.listenedMs = session.currentTrackListened;
    const ratio = lastEntry.durationMs > 0
      ? lastEntry.listenedMs / lastEntry.durationMs
      : 1;
    lastEntry.skipped = ratio < 0.8;
    lastEntry.finalized = true;
    if (lastEntry.skipped) session.skips++;
  }

  pushHistoryEntry(newTrack);
}

// --- In-memory cache (write-through to storage) ---
//
// MV3 workers can be evicted ~30s after going idle, so we persist each
// increment immediately rather than buffering on a timer that may never
// fire. These updates run at most once per track change, so the write
// volume is trivial.

export function flush() {
  return enqueue(async () => {
    await loadSession();
    const batch = {};
    if (peakHoursCache) batch.peakHours = peakHoursCache;
    if (musicMemoryCache) batch.musicMemory = musicMemoryCache;
    if (streakCache) batch.streak = streakCache;
    if (Object.keys(batch).length) await storage.setAll(batch);
  });
}

export function invalidateCaches() {
  peakHoursCache = null;
  musicMemoryCache = null;
  streakCache = null;
}

// --- Streak ---

function localDateStr(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function updateStreak() {
  return enqueue(async () => {
    if (!streakCache) streakCache = (await storage.get('streak')) || { count: 0, lastDate: null };
    const today = localDateStr(new Date());
    if (streakCache.lastDate === today) return streakCache;

    const d = new Date();
    d.setDate(d.getDate() - 1);
    const yesterday = localDateStr(d);
    if (streakCache.lastDate === yesterday) {
      streakCache.count++;
    } else {
      streakCache.count = 1;
    }
    streakCache.lastDate = today;
    await storage.set('streak', streakCache);
    return streakCache;
  });
}

export function getStreak() {
  return enqueue(async () => {
    if (!streakCache) streakCache = (await storage.get('streak')) || { count: 0, lastDate: null };
    const today = localDateStr(new Date());
    const d = new Date();
    d.setDate(d.getDate() - 1);
    const yesterday = localDateStr(d);
    if (streakCache.lastDate !== today && streakCache.lastDate !== yesterday) {
      if (streakCache.count !== 0) {
        streakCache.count = 0;
        await storage.set('streak', streakCache);
      }
      return streakCache;
    }
    return streakCache;
  });
}

// --- Peak Hours ---

function validPeakHours(arr) {
  return Array.isArray(arr) && arr.length === 24 && arr.every(v => typeof v === 'number' && Number.isFinite(v));
}

export function getPeakHours() {
  return enqueue(async () => {
    if (!peakHoursCache) {
      const stored = await storage.get('peakHours');
      peakHoursCache = validPeakHours(stored) ? stored : new Array(24).fill(0);
    }
    return peakHoursCache;
  });
}

// --- Music Memory ---

function emptyMemory() {
  return new Array(168).fill(null).map(() => ({ plays: 0, energy: 0 }));
}

function validMusicMemory(value) {
  return Array.isArray(value) && value.length === 168 &&
    value.every(slot => slot && typeof slot === 'object' &&
      typeof slot.plays === 'number' && typeof slot.energy === 'number');
}

export function getMusicMemory() {
  return enqueue(async () => {
    if (!musicMemoryCache) {
      const stored = await storage.get('musicMemory');
      musicMemoryCache = validMusicMemory(stored) ? stored : emptyMemory();
    }
    return musicMemoryCache;
  });
}

// Combined write — avoids two separate storage.set calls per track change.
export function updateTrackAnalytics(energy) {
  return enqueue(async () => {
    if (!peakHoursCache) {
      const stored = await storage.get('peakHours');
      peakHoursCache = validPeakHours(stored) ? stored : new Array(24).fill(0);
    }
    if (!musicMemoryCache) {
      const stored = await storage.get('musicMemory');
      musicMemoryCache = validMusicMemory(stored) ? stored : emptyMemory();
    }

    const now = new Date();
    peakHoursCache[now.getHours()]++;

    const slot = now.getDay() * 24 + now.getHours();
    musicMemoryCache[slot].plays++;
    musicMemoryCache[slot].energy += energy;

    await storage.setAll({ peakHours: peakHoursCache, musicMemory: musicMemoryCache });
  });
}
