import { isSpotifyCatalogId } from '../utils/artist-releases.js';

// A pager belongs to one open popup view. It has no persistent storage or timer.
export function createArtistPager(send, render) {
  let view = null;
  let seq = 0;
  let seen;
  function open(artistId) {
    if (!isSpotifyCatalogId(artistId)) return false;
    seen = new Set();
    view = { artistId, items: [], nextOffset: 0, loading: false, error: '' };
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
      for (const item of message.data.items) {
        if (!isSpotifyCatalogId(item?.id) || seen.has(item.id)) continue;
        seen.add(item.id);
        view.items.push(item);
      }
      const next = message.data.nextOffset;
      view.nextOffset = Number.isSafeInteger(next) && next > message.offset ? next : null;
    }
    render(view);
  }
  return { open, close, load, receive };
}
