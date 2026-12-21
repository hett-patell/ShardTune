import { esc } from '../utils/dom.js';
import { isSpotifyCatalogId, releaseGroups } from '../utils/artist-releases.js';
import { createArtistPager } from './artist-pager.js';

export function artistBrowseAction(uri, name) {
  if (typeof uri !== 'string' || !uri.startsWith('spotify:artist:')) return '';
  const id = uri.slice('spotify:artist:'.length);
  if (!isSpotifyCatalogId(id)) return '';
  return `<button type="button" class="text-btn artist-browse" data-artist-id="${id}" data-artist-name="${esc(name)}" aria-label="Browse releases by ${esc(name)}">Browse</button>`;
}

export function bindArtistBrowser({send, list, more, status, link, continuation}) {
  let current = null;
  let rendered = 0;
  const sections = new Map();

  function render(view) {
    if (!view || view !== current) {
      current = view;
      rendered = 0;
      sections.clear();
      list.replaceChildren();
      link.removeAttribute('href');
      continuation.removeAttribute('href');
      if (view) {
        link.href = continuation.href = 'https://open.spotify.com/artist/' + view.artistId;
        for (const [group, title] of releaseGroups) {
          const section = document.createElement('section');
          const heading = document.createElement('h3');
          heading.className = 'eyebrow';
          heading.textContent = title;
          section.hidden = true;
          section.append(heading);
          list.append(section);
          sections.set(group, section);
        }
      }
    }
    if (!view) {
      more.hidden = continuation.hidden = true;
      status.textContent = '';
      return;
    }
    // Append only new rows. Updating a pending request must not replace an
    // existing focused release or reorder releases already shown in a group.
    while (rendered < view.items.length) {
      const release = view.items[rendered++];
      const section = sections.get(release.group) || sections.get('other');
      const row = document.createElement('a');
      row.className = 'row';
      row.href = 'https://open.spotify.com/album/' + release.id;
      row.target = '_blank';
      row.rel = 'noopener noreferrer';
      const name = document.createElement('span');
      name.className = 'row-main row-name';
      name.textContent = release.name;
      row.append(name);
      if (release.releaseDate) {
        const when = document.createElement('span');
        when.className = 'row-sub';
        when.textContent = release.releaseDate;
        row.append(when);
      }
      section.hidden = false;
      section.append(row);
    }
    const finished = view.nextOffset === null;
    status.textContent = view.error || (view.loading ? 'Loading releases…'
      : view.limited ? 'More releases are available on Spotify.'
      : !view.items.length ? (finished ? 'No releases found for this artist.' : 'No releases on this page.')
      : 'Open a release on Spotify.');
    continuation.hidden = !finished;
    if (finished && document.activeElement === more) continuation.focus();
    more.hidden = finished;
    // Keep the keyboard position while a page loads; the pager rejects
    // activations while a request is pending.
    more.setAttribute('aria-disabled', String(view.loading));
    more.textContent = view.error ? 'Retry' : 'Load more';
  }

  const pager = createArtistPager(send, render);
  more.addEventListener('click', pager.load);
  return pager;
}
