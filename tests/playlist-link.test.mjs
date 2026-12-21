import { expect, test } from 'bun:test';

const id = '3cEYpjA9oz9GiPac4AsH4n';
const web = 'https://open.spotify.com/playlist/' + id;
const itemsUrl = 'https://api.spotify.com/v1/playlists/' + id + '/items';
const sample = (type, extra = {}) => ({ type, uri: 'spotify:' + type + ':' + id, name: type, ...extra });
const link = () => import('../utils/playlist-link.js');

test('a shared link, regional link, and Spotify playlist URI resolve to the same ID', async () => {
  const { parsePlaylistLink } = await link();
  for (const value of [web, web + '/', web + '?si=copy-token#open', '  ' + web + '  ',
    'https://open.spotify.com/intl-de/playlist/' + id, 'spotify:playlist:' + id]) {
    expect(parsePlaylistLink(value)).toBe(id);
  }
});

test('unsupported input cannot become a request or redirect', async () => {
  const { parsePlaylistLink } = await link();
  for (const value of [null, {}, '', id, web + '/extra', web + 'Z', 'spotify:track:' + id,
    web.replace('/playlist/', '/track/../playlist/'), web.replace('/playlist/', '/playlist/%2f'),
    web.replace('https:', 'http:'), web.replace('open.spotify.com', 'open.spotify.com.evil.test'),
    web.replace('.com/', '.com@evil.test/'), web.replace('.com/', '.com:9000/'),
    web.replace('open.spotify.com', 'user:pass@open.spotify.com'), web.replace('.com/', '.com\\'),
    'https://spotify.link/shortcode', web + '?q=' + 'a'.repeat(2050)]) {
    expect(parsePlaylistLink(value)).toBeNull();
  }
});

test('playlist pages use one known API path, bounded offsets, and no user-supplied URL', async () => {
  const { playlistItemsPath } = await link();
  const url = new URL(playlistItemsPath(id, 50, 100), 'https://api.spotify.com/v1/');
  expect(url.pathname).toBe('/playlists/' + id + '/items');
  expect(Object.fromEntries(url.searchParams)).toEqual({limit:'50',offset:'100',additional_types:'track,episode'});
  for (const value of ['..', web, 'abc', '../me/player']) expect(() => playlistItemsPath(value, 50, 0)).toThrow();
  for (const [limit, offset] of [[101, 0], [0, 0], [50, -1], [50, 2.5], [50, '20'], [50, Number.MAX_SAFE_INTEGER]]) {
    expect(() => playlistItemsPath(id, limit, offset)).toThrow();
  }
});

test('paging counts Spotify positions, including unavailable entries, and never follows next URLs', async () => {
  const { playlistPageView } = await link();
  const view = playlistPageView({total:92,next:itemsUrl + '?limit=20&offset=70',items:[
    {item:null}, {item:sample('track')}, {item:sample('track', {is_local:true})},
    {track:sample('episode')}, {item:sample('show')}, {item:sample('track',{is_playable:false})}
  ]}, 50, id);
  expect(view.rows.map(row => [row.position, row.item.type])).toEqual([[52,'track'],[54,'episode']]);
  expect(view.rows[0].episodeUrl).toBeNull();
  expect(view.rows[1].episodeUrl).toBe('https://open.spotify.com/episode/' + id);
  expect(view.nextOffset).toBe(70);
  expect(view.total).toBe(92);
  expect(view.count).toBe(6);
  expect(playlistPageView({items:[],next:'also-unused',total:0}, 0, id).nextOffset).toBeNull();
  expect(playlistPageView({items:[{item:null}],next:null,total:1}, 0, id).rows).toEqual([]);
  expect(playlistPageView({items:null}, 0, id)).toBeNull();
});

test('an empty playlist page can still have a valid later page', async () => {
  const { playlistPageView } = await link();
  const view = playlistPageView({items:[],next:itemsUrl + '?offset=20',total:25}, 0, id);
  expect(view.rows).toEqual([]);
  expect(view.nextOffset).toBe(20);
});

test('next must identify a strictly later page of the same Spotify playlist', async () => {
  const { playlistPageView } = await link();
  for (const next of [
    itemsUrl + '?offset=40', itemsUrl + '?offset=20', itemsUrl + '?offset=60.5',
    itemsUrl + '?offset=60&offset=80', itemsUrl + '?offset=9007199254740991',
    itemsUrl.replace(id, '1S74b33a2GLFlky2CyPPxv') + '?offset=60',
    itemsUrl.replace('api.spotify.com', 'example.invalid') + '?offset=60'
  ]) {
    expect(playlistPageView({items:[{item:sample('track')}],next,total:100}, 40, id).nextOffset).toBeNull();
  }
});

test('only twenty items are shown even if the API response is larger than a browse page', async () => {
  const { playlistPageView } = await link();
  const items = Array.from({length:25}, () => ({item:sample('track')}));
  expect(playlistPageView({items,next:null,total:25}, 0, id).rows).toHaveLength(20);
});

test('a content-restricted playlist track is not presented as playable without is_playable', async () => {
  const { playlistPageView } = await link();
  const items = [{item:sample('track', {restrictions:{reason:'explicit'}})}, {item:sample('track')}];
  expect(playlistPageView({items,next:null,total:2}, 0, id).rows.map(row => row.position)).toEqual([2]);
});

test('missing or inaccessible playlists do not look empty; an explicit cooldown keeps its retry time', async () => {
  const { playlistErrorMessage } = await link();
  expect(playlistErrorMessage({status:403})).toMatch(/access.*playlist|playlist.*access/i);
  expect(playlistErrorMessage({status:404})).toMatch(/not found|unavailable/i);
  expect(playlistErrorMessage({status:429,message:'Spotify quota exceeded. Try again in 12 min.'})).toContain('12 min');
});
