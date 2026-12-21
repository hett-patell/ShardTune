// Runs in a fresh process: storage.js captures chrome.storage.local at import.
// This stays independent of Bun's module cache and the other OAuth/worker fixtures.
import assert from 'node:assert/strict';

const artist = '0TnOYISbd1XYRBk9myaseg';
const other = '1vCWHaC5f2uS3yhpwWbIA6';
const album = '2up3OPMp9Tb4dAKM2erWXQ';
const values = { spotifySessionId:'fixture', access_token:'fixture-token', expires_at:Date.now() + 3600000 };
globalThis.chrome = { storage:{ local:{
  async get(keys) { return Object.fromEntries([keys].flat().filter(k => k in values).map(k => [k,values[k]])); },
  async set(fields) { Object.assign(values,fields); },
  async remove(keys) { for (const k of [keys].flat()) delete values[k]; },
} } };
const { getArtistReleases, getUserProfile } = await import('../../utils/spotify.js');
const calls = [];
globalThis.fetch = async (url, options) => {
  assert.equal(options.headers.Authorization, 'Bearer fixture-token');
  const u = new URL(url);
  calls.push(u);
  assert.equal(u.origin, 'https://api.spotify.com');
  if (u.pathname === '/v1/me') return Response.json({ id:'fixture-profile' });
  assert.equal(u.pathname, '/v1/artists/' + artist + '/albums');
  assert.equal(u.searchParams.get('limit'), '10');
  if (u.searchParams.get('offset') === '10') return Response.json({ error:{reason:'QUOTA_EXCEEDED'} },
    {status:429, headers:{'Retry-After':'60'}});
  assert.equal(u.searchParams.get('offset'), '0');
  return Response.json({items:[{id:album, name:'Test release', album_type:'album', album_group:'appears_on', release_date:'2026'}],
    next:'https://api.spotify.com/v1/artists/' + artist + '/albums?offset=10&limit=10'});
};
assert.deepEqual(await getArtistReleases(artist, 0, 'fixture'), {
  items:[{id:album, name:'Test release', group:'appears_on', releaseDate:'2026'}], nextOffset:10});
assert.equal(calls.length,1);
await assert.rejects(getArtistReleases(other, 0, 'old-account'), {code:'STALE_SESSION'});
await assert.rejects(getArtistReleases(artist, 10, 'fixture'), {code:'QUOTA_EXCEEDED'});
await assert.rejects(getArtistReleases(other, 0, 'fixture'), {code:'QUOTA_EXCEEDED'});
assert.equal(calls.length,2);
assert.deepEqual(await getUserProfile(), {id:'fixture-profile'});
assert.equal(calls.length,3);
