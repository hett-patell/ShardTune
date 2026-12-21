const idPattern = /^[a-zA-Z0-9]{22}$/;
export const ARTIST_RELEASE_PAGE_SIZE = 10; // Personal Get Artist's Albums caps each page at ten.
export const releaseGroups = [
  ['album', 'Albums'], ['single', 'Singles'], ['appears_on', 'Appears on'],
  ['compilation', 'Compilations'], ['other', 'Other releases'],
];
const knownGroups = new Set(releaseGroups.map(([group]) => group));

export function isSpotifyCatalogId(id) {
  return typeof id === 'string' && idPattern.test(id);
}

export function artistReleasesPath(artistId, offset = 0) {
  if (!isSpotifyCatalogId(artistId)) throw new Error('Invalid Spotify artist ID.');
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid Spotify release page.');
  // Personal returns all groups when include_groups is omitted.
  return `/artists/${artistId}/albums?limit=${ARTIST_RELEASE_PAGE_SIZE}&offset=${offset}`;
}

function followingOffset(next, artistId, current) {
  if (typeof next !== 'string' || !next) return null;
  try {
    const url = new URL(next);
    if (url.origin !== 'https://api.spotify.com' || url.username || url.password ||
        url.pathname !== `/v1/artists/${artistId}/albums`) return null;
    const values = url.searchParams.getAll('offset');
    if (values.length !== 1 || !/^\d+$/.test(values[0])) return null;
    const offset = Number(values[0]);
    return Number.isSafeInteger(offset) && offset > current ? offset : null;
  } catch {
    return null;
  }
}

export function artistReleasePage(page, artistId, offset) {
  if (!Array.isArray(page?.items)) throw new Error('Spotify did not return a release list.');
  const items = [];
  for (const album of page.items.slice(0, ARTIST_RELEASE_PAGE_SIZE)) {
    if (!isSpotifyCatalogId(album?.id)) continue;
    // album_type does not describe this artist's relationship to the release.
    items.push({
      id: album.id,
      group: knownGroups.has(album.album_group) ? album.album_group : 'other',
      name: typeof album.name === 'string' && album.name ? album.name : 'Untitled release',
      releaseDate: typeof album.release_date === 'string' ? album.release_date : '',
    });
  }
  // Only the offset is returned. Never fetch or pass through an arbitrary next URL.
  return { items, nextOffset: followingOffset(page.next, artistId, offset) };
}
