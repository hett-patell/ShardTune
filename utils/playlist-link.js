const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;
const MAX_INPUT = 2048;
const MAX_OFFSET = Number.MAX_SAFE_INTEGER - 100;
export const PLAYLIST_PAGE_SIZE = 20;

// Extract the ID locally. The pasted URL (including any share token) is never
// fetched, forwarded to the worker, or saved. Shortlinks require a redirect
// and are deliberately not accepted.
export function parsePlaylistLink(input) {
  if (typeof input !== 'string' || input.length > MAX_INPUT) return null;
  const text = input.trim();
  const uri = /^spotify:playlist:([A-Za-z0-9]{22})$/.exec(text);
  if (uri) return uri[1];
  const host = /^https:\/\/open\.spotify\.com\//i.exec(text);
  if (!host || /[\s\\\u0000-\u001f\u007f]/.test(text)) return null;
  return /^(?:intl-[a-z]{2}(?:-[A-Za-z]{2})?\/)?playlist\/([A-Za-z0-9]{22})\/?(?:[?#].*)?$/.exec(text.slice(host[0].length))?.[1] ?? null;
}

export function playlistItemsPath(id, limit, offset) {
  if (typeof id !== 'string' || !SPOTIFY_ID.test(id)) throw new Error('Invalid Spotify playlist ID.');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isSafeInteger(offset) || offset < 0 || offset > MAX_OFFSET) {
    throw new Error('Invalid Spotify playlist page.');
  }
  const params = new URLSearchParams({ limit, offset, additional_types: 'track,episode' });
  return '/playlists/' + id + '/items?' + params;
}

function nextPlaylistOffset(next, id, current) {
  if (typeof next !== 'string' || !SPOTIFY_ID.test(id)) return null;
  try {
    const url = new URL(next);
    if (url.origin !== 'https://api.spotify.com' || url.username || url.password ||
        url.pathname !== '/v1/playlists/' + id + '/items') return null;
    const values = url.searchParams.getAll('offset');
    if (values.length !== 1 || !/^\d+$/.test(values[0])) return null;
    const offset = Number(values[0]);
    return Number.isSafeInteger(offset) && offset > current && offset <= MAX_OFFSET ? offset : null;
  } catch {
    return null;
  }
}

export function playlistPageView(page, offset, id) {
  if (!Array.isArray(page?.items)) return null;
  const items = page.items.slice(0, PLAYLIST_PAGE_SIZE);
  const rows = [];
  for (const [i, entry] of items.entries()) {
    const item = entry?.item ?? entry?.track;
    if (!item || entry.is_local || item.is_local || item.is_playable === false ||
        !['track', 'episode'].includes(item.type) || typeof item.uri !== 'string') continue;
    if (item.type === 'track' && item.restrictions?.reason) continue;
    const prefix = 'spotify:' + item.type + ':';
    const id = item.uri.startsWith(prefix) ? item.uri.slice(prefix.length) : '';
    if (!SPOTIFY_ID.test(id)) continue;
    const episodeUrl = item.type === 'episode' ? 'https://open.spotify.com/episode/' + id : null;
    rows.push({ item, position: offset + i + 1, episodeUrl });
  }
  const total = Number.isSafeInteger(page.total) && page.total >= 0 ? page.total : null;
  // Spotify can return short or empty pages before the end. Read the offset
  // from its next link, but construct the actual request from the playlist ID.
  return { rows, count: items.length, total, nextOffset: nextPlaylistOffset(page.next, id, offset) };
}

export function playlistErrorMessage(error) {
  if (error?.status === 403) return 'This account can’t access this playlist. Check its sharing settings and the app’s Spotify permissions.';
  if (error?.status === 404) return 'Playlist not found or unavailable. It may be private, removed, or a Spotify editorial playlist.';
  return error?.message || 'Could not load this playlist. Try again.';
}
