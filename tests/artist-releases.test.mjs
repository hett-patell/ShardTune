import { expect, test } from 'bun:test';
import { artistReleasesPath, artistReleasePage, releaseGroups } from '../utils/artist-releases.js';
import { createArtistPager } from '../popup/artist-pager.js';

const artist = '0TnOYISbd1XYRBk9myaseg';
const other = '1vCWHaC5f2uS3yhpwWbIA6';
const album = '2up3OPMp9Tb4dAKM2erWXQ';
const single = '6Qm5Fz1FTu4s3cYwXNrer9';
const result = (id, group, name = 'Example') => ({ id, album_group: group, album_type: 'album', name, release_date: '2026-12' });
const next = (id, offset) => 'https://api.spotify.com/v1/artists/' + id + '/albums?limit=10&offset=' + offset;

test('discography requests at most ten releases, all four groups and only one canonical artist', () => {
  const u = new URL(artistReleasesPath(artist, 10), 'https://api.spotify.com');
  expect(u.pathname).toBe('/artists/' + artist + '/albums');
  expect(u.searchParams.get('limit')).toBe('10');
  expect(u.searchParams.get('offset')).toBe('10');
  for (const input of [null, '../../me', 'https://open.spotify.com/artist/' + artist, artist + '/x']) {
    expect(() => artistReleasesPath(input, 0)).toThrow();
  }
  for (const off of [-1, 1.1, '0', Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => artistReleasesPath(artist, off)).toThrow();
  }
  // Omitting include_groups also includes all groups in Spotify Personal.
  const groups = u.searchParams.get('include_groups');
  if (groups) expect(groups.split(',').sort()).toEqual(['album', 'appears_on', 'compilation', 'single']);
});

test('artist-relative album_group wins over album_type; unknown groups do not lie about appearances', () => {
  const items = [result(album, 'appears_on'), result(single, undefined), null, result('/foreign', 'album')];
  expect(artistReleasePage({items, next:next(artist,10)}, artist, 0)).toEqual({
    items:[{id:album, group:'appears_on', name:'Example', releaseDate:'2026-12'},
           {id:single, group:'other', name:'Example', releaseDate:'2026-12'}], nextOffset:10});
  expect(new Map(releaseGroups).get('compilation')).toBe('Compilations');
});

test('malformed pages report failure; a bad next link is never followed or turned into infinite pagination', () => {
  expect(() => artistReleasePage({}, artist, 0)).toThrow();
  for (const link of [undefined,null,'https://example.org',next(other,10),next(artist,0),next(artist,2.5),next(artist,-10)]) {
    expect(artistReleasePage({items:[],next:link},artist,0).nextOffset).toBeNull();
  }
});

test('pages are user-driven, retain previously loaded releases on error, and deduplicate album IDs', () => {
  const calls = [];
  let view;
  const pager = createArtistPager(m => { calls.push(m); return true; }, v => { view = v; });
  expect(calls).toBeEmpty();
  pager.open(artist);
  pager.load();
  expect(calls).toHaveLength(1);
  const first = calls[0];
  const one = artistReleasePage({items:[result(album, 'album')],next:next(artist,10)},artist,0);
  pager.receive({...first,data:one});
  expect(calls).toHaveLength(1);
  expect(view.items.map(a => a.id)).toEqual([album]);
  pager.load();
  const second = calls[1];
  expect(second.offset).toBe(10);
  pager.receive({...second,error:'Rate limited'});
  expect(view.error).toBe('Rate limited');
  expect(view.items).toHaveLength(1);
  pager.load();
  const retry = calls[2];
  expect(retry.offset).toBe(10);
  expect(retry.seq).not.toBe(second.seq);
  pager.receive({...second,data:{items:[],nextOffset:null}});
  expect(view.loading).toBe(true);
  pager.receive({...retry,data:artistReleasePage({items:[result(album,'album'),result(single,'single')],next:null},artist,10)});
  expect(view.items.map(a => a.id)).toEqual([album,single]);
  pager.load();
  expect(calls).toHaveLength(3);
});

test('switching artists, closing, and mismatched page replies cannot resurface stale data', () => {
  let view;
  const calls=[];
  const pager = createArtistPager(m => {calls.push(m); return true}, v=>{view=v});
  pager.open(artist);
  pager.open(other);
  const reply={data:{items:[{id:album,group:'album',name:'Old',releaseDate:''}],nextOffset:null}};
  for (const msg of [calls[0],{...calls[1],artistId:artist},{...calls[1],offset:20}]) {
    pager.receive({...msg,...reply});
    expect(view.items).toBeEmpty();
    expect(view.loading).toBe(true);
  }
  pager.close();
  pager.receive({...calls[1],...reply});
  expect(view).toBeNull();
});

test('Spotify HTTP adapter binds the session, follows no page implicitly, and shares only the artist quota', () => {
  const result = Bun.spawnSync([process.execPath, new URL('./fixtures/artist-http.mjs', import.meta.url).pathname]);
  if (result.exitCode) throw new Error(result.stderr.toString() || 'Artist HTTP fixture failed');
});
