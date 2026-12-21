import { ARTIST_RELEASE_PAGE_SIZE, isSpotifyCatalogId } from '../utils/artist-releases.js';

// A two-page preview keeps the popup small even for artists with very long
// discographies. Spotify remains the place to browse the rest.
const MAX_PREVIEW_PAGES = 2;

// A pager belongs to one open popup view. It has no persistent storage or timer.
export function createArtistPager(send, render) {
  let view = null;
  let seq = 0;
  let seen;
  let loadedPages = 0;
  function open(artistId) {
    if (!isSpotifyCatalogId(artistId)) return false;
    seen = new Set();
    loadedPages = 0;
    view = { artistId, items: [], nextOffset: 0, loading: false, limited: false, error: '' };
    load();
    return true;
  }

  function close() {
    view = null;
    seen = null;
    render(null);
  }

  function load() {
    if (!view || view.loading || view.nextOffset === null) return;
    view.error = '';
    view.loading = true;
    const request = { action: 'get-artist-releases', artistId: view.artistId, offset: view.nextOffset, seq: ++seq };
    render(view);
    if (!send(request)) receive({ ...request, error: 'Could not reach ShardTune. Try again.' });
  }

  function receive(message) {
    if (!view?.loading || message.seq !== seq ||
        message.artistId !== view.artistId || message.offset !== view.nextOffset) return;
    view.loading = false;
    if (message.error || !Array.isArray(message.data?.items)) {
      view.error = message.error || 'Could not load these releases.';
    } else {
      loadedPages++;
      for (const item of message.data.items.slice(0, ARTIST_RELEASE_PAGE_SIZE)) {
        if (!isSpotifyCatalogId(item?.id) || seen.has(item.id)) continue;
        seen.add(item.id);
        view.items.push(item);
      }
      const next = message.data.nextOffset;
      const hasMore = Number.isSafeInteger(next) && next > message.offset;
      view.limited = hasMore && loadedPages >= MAX_PREVIEW_PAGES;
      view.nextOffset = hasMore && !view.limited ? next : null;
    }
    render(view);
  }
  return { open, close, load, receive };
}
