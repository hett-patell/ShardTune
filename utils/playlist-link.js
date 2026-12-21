const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;
const MAX_INPUT = 2048;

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
      !Number.isSafeInteger(offset) || offset < 0 || offset > Number.MAX_SAFE_INTEGER - 100) {
    throw new Error('Invalid Spotify playlist page.');
  }
  const params = new URLSearchParams({ limit, offset, additional_types: 'track,episode' });
  return '/playlists/' + id + '/items?' + params;
}

export function playlistPageView(page, offset) {
  if (!Array.isArray(page?.items)) return null;
  const rows = [];
  for (const [i, entry] of page.items.entries()) {
    const item = entry?.item ?? entry?.track;
    if (!item || entry.is_local || item.is_local || item.is_playable === false ||
        !['track', 'episode'].includes(item.type) || typeof item.uri !== 'string') continue;
    const prefix = 'spotify:' + item.type + ':';
    const id = item.uri.startsWith(prefix) ? item.uri.slice(prefix.length) : '';
    if (!SPOTIFY_ID.test(id)) continue;
    const episodeUrl = item.type === 'episode' ? 'https://open.spotify.com/episode/' + id : null;
    rows.push({ item, position: offset + i + 1, episodeUrl });
  }
  const count = page.items.length;
  const total = Number.isSafeInteger(page.total) && page.total >= 0 ? page.total : null;
  // Use Spotify's next as a presence flag only. Construct subsequent requests
  // from the same validated playlist ID and a numeric offset, never its URL.
  return { rows, count, total, nextOffset: page.next && count ? offset + count : null };
}

export function playlistErrorMessage(error) {
  if (error?.status === 403) return 'This account can’t access this playlist. Check its sharing settings and the app’s Spotify permissions.';
  if (error?.status === 404) return 'Playlist not found or unavailable. It may be private, removed, or a Spotify editorial playlist.';
  return error?.message || 'Could not load this playlist. Try again.';
}
