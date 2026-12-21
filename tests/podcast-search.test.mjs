import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const showId = '5as23R7U9gKk3mI95eJGGN';
const episodeId = '5Xt5DXGzch68nYYamXrNxZ';
const show = { id: showId, type: 'show', name: 'Field Notes', total_episodes: 17 };
const episode = { type: 'episode', uri: 'spotify:episode:' + episodeId, name: 'The Pilot', duration_ms: 1_800_000, release_date: '2026-10' };
const render = async data => (await import('../popup/podcast-search.js')).podcastResultsHTML(data);

test('default music search and podcast search have separately labelled, controlled result panels', () => {
  const markup = readFileSync(new URL('../popup/popup.html', import.meta.url), 'utf8');
  for (const suffix of ['music', 'podcasts']) {
    const re = new RegExp('<button[^>]*id="search-' + suffix + '-tab"[^>]*>');
    const tab = markup.match(re)?.[0];
    expect(tab).toBeDefined();
    expect(tab).toContain('role="tab"');
    expect(tab).toContain('aria-selected="' + (suffix === 'music') + '"');
    const panelId = /aria-controls="([^"]+)"/.exec(tab)[1];
    const panel = markup.match(new RegExp('<div[^>]*id="' + panelId + '"[^>]*>'))[0];
    expect(panel).toContain('role="tabpanel"');
    expect(panel).toContain('aria-labelledby="search-' + suffix + '-tab"');
  }
});

test('podcast best match is optional and deduplicated across the Spotify result groups', async () => {
  const html = await render({ best_match: { items: [episode] }, shows: { items: [show] }, episodes: { items: [episode, null] } });
  expect(html).toContain('Best match');
  expect(html).toContain('Shows');
  expect(html).toContain('30 min');
  expect(html).toContain('2026-10');
  expect(html).toContain('17 episodes');
  for (const [type, id] of [['show', showId], ['episode', episodeId]]) {
    expect(html.split('href="https://open.spotify.com/' + type + '/' + id + '"').length - 1).toBe(1);
  }
  expect(html).toContain('Open in Spotify');
  expect(html).not.toContain('<button');
  const simple = await render({ shows: { items: [show] }, episodes: { items: [episode] } });
  expect(simple).not.toContain('Best match');
  expect(simple).toContain('Episodes');
});

test('podcast links are constructed from typed IDs, not remote URLs or markup', async () => {
  const data = { shows: { items: [
    { ...show, name: '<One & Two>', publisher: '<Publisher>', external_urls: { spotify: 'https://elsewhere.invalid/' } },
    { type: 'artist', uri: 'spotify:artist:' + showId, name: 'not a show' },
    { type: 'show', id: '../elsewhere', name: 'bad id' },
    { type: 'show', uri: 'spotify:episode:' + episodeId, name: 'mismatched URI' },
    { type: 'show', id: showId + '1', name: '  ' }
  ] } };
  const html = await render(data);
  expect(html.match(/<a\b/g)?.length).toBe(1);
  expect(html).toContain('&lt;One &amp; Two&gt;');
  expect(html).toContain('&lt;Publisher&gt;');
  expect(html).toContain('target="_blank"');
  expect(html).toContain('rel="noopener noreferrer"');
  expect(html).not.toContain('elsewhere');
  expect(html).not.toContain('mismatched');
});

test('episode results show Spotify’s podcast name and only mark explicitly labeled content', async () => {
  const otherEpisodeId = '2up3OPMp9Tb4dAKM2erWXQ';
  const html = await render({ episodes: { items: [
    { ...episode, show: { name: '  Field Notes <Live>  ' }, explicit: true },
    { type: 'episode', id: otherEpisodeId, name: 'Another Pilot', explicit: false },
  ] } });
  const episodeRow = html.match(/<a[^>]*aria-label="Open in Spotify: The Pilot[^"]*"[^>]*>[\s\S]*?<\/a>/)?.[0];
  expect(episodeRow).toContain('Field Notes &lt;Live&gt;');
  expect(episodeRow).not.toContain('Field Notes <Live>');
  expect(episodeRow).toMatch(/aria-label="[^"]*Field Notes &lt;Live&gt;[^"]*explicit[^"]*"/);
  expect(episodeRow).toContain('class="podcast-explicit"');
  expect(html.match(/class="podcast-explicit"/g)).toHaveLength(1);
  expect(html).not.toContain('Unknown show');
});

test('a duplicate episode can supply missing show information for the Best Match row', async () => {
  const html = await render({
    best_match: { items: [episode] },
    episodes: { items: [{ ...episode, show: { name: 'Field Notes' } }] },
  });
  expect(html).toContain('Best match');
  expect(html).toContain('Field Notes');
  expect(html.split('href="https://open.spotify.com/episode/' + episodeId + '"')).toHaveLength(2);
});

test('podcast browsing shows no more than twenty unique results at once', async () => {
  const items = Array.from({ length: 25 }, (_, index) => ({
    type: 'episode', id: String(index).padStart(22, '0'), name: 'Episode ' + index,
  }));
  const html = await render({
    best_match: { items: [episode] }, shows: { items: [show] }, episodes: { items },
  });
  expect(html).toContain('Best match');
  expect(html).toContain('Field Notes');
  expect(html.match(/class="row podcast-open"/g)).toHaveLength(20);
});

test('empty, partial and unexpected catalog responses do not masquerade as podcast results', async () => {
  const emptyText = 'No shows or episodes found';
  expect(await render({})).toContain(emptyText);
  expect(await render({ shows: { items: {} }, episodes: { items: [null, {}] }, best_match: { items: [{ ...show, type: 'artist' }] } })).toContain(emptyText);
  const onlyEpisode = await render({ episodes: { items: [{ id: episodeId, name: 'Short episode' }] } });
  expect(onlyEpisode).toContain('/episode/' + episodeId);
  expect(onlyEpisode).not.toContain('undefined');
  expect(onlyEpisode).not.toContain('0 min');
});
