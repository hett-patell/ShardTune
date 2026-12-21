import unittest
from catalog_fixture import Popup, track

ARTIST = {'type':'artist','id':'1S74b33a2GLFlky2CyPPxv','name':'Glass Harbour','uri':'spotify:artist:1S74b33a2GLFlky2CyPPxv','images':[]}
SHOW = {'type':'show','id':'1S74b33a2GLFlky2CyPPxv','name':'Fictional Podcast','publisher':'Fixture Network','images':[]}
EPISODE = {'type':'episode','id':'6rqhFgbbKwnb9MLmUQDhG6','name':'Fixture Episode','duration_ms':132000,'images':[]}
PLAYLIST_ID = '1S74b33a2GLFlky2CyPPxv'
PLAYLIST_URL = 'https://open.spotify.com/playlist/' + PLAYLIST_ID
PLAYLIST_API_URL = 'https://api.spotify.com/v1/playlists/' + PLAYLIST_ID + '/items'
TRACK_ID = '6rqhFgbbKwnb9MLmUQDhG6'

class CatalogSmoke(Popup):
    def test_music_search_still_plays_tracks(self):
        self.connect()
        self.page.locator('#search-btn').click()
        self.page.locator('#search-input').fill('fixture')
        m = self.wait_for('search')
        self.assertEqual(m['types'],['track','artist'])
        self.send({'type':'search-results', 'seq':m['seq'], 'data':{'tracks':{'items':[track('6rqhFgbbKwnb9MLmUQDhG6','Fixture Song')]}, 'artists':{'items':[]}}})
        self.page.locator('#search-results .search-play[data-type=track]').click()
        self.assertEqual(self.wait_for('play')['uris'], ['spotify:track:6rqhFgbbKwnb9MLmUQDhG6'])
        self.assertEqual(self.errors, [])

    def test_catalog_search_does_not_wait_for_playback_poll(self):
        self.page.evaluate("""
          localStorage.setItem('shardtune-test-storage',
            JSON.stringify({access_token:'fixture-session'}));
        """)
        self.page.reload()
        self.wait_until("window.ports.length > 0")
        self.page.locator('#search-btn').click()
        self.page.locator('#search-input').fill('fixture')
        self.assertEqual(self.wait_for('search')['query'], 'fixture')
        self.assertEqual(self.errors, [])

    def test_podcasts_change_search_scope_and_use_spotify_links(self):
        self.connect()
        self.page.locator('#search-btn').click()
        self.page.locator('#search-input').fill('fixture')
        music = self.wait_for('search')
        self.page.locator('#search-podcasts-tab').click()
        if not self.page.locator('#search-input').input_value():
            self.page.locator('#search-input').fill('fixture')
        m = self.wait_for('search',2)
        self.assertEqual(set(m['types']),{'show','episode'})
        self.send({'type':'search-results','seq':music['seq'],'data':{'tracks':{'items':[track('6rqhFgbbKwnb9MLmUQDhG6','Stale Music')]}}})
        self.send({'type':'search-results','seq':m['seq'],'data':{'best_match':{'items':[SHOW]},'shows':{'items':[SHOW]},'episodes':{'items':[EPISODE]}}})
        self.assertEqual(self.page.locator('#search-results a[href$="/show/'+SHOW['id']+'"]').count(),1)
        self.assertEqual(self.page.locator('#search-results a[href$="/episode/'+EPISODE['id']+'"]').count(),1)
        self.assertNotIn('Stale Music',self.page.locator('#podcast-search-results').inner_text())
        self.assertEqual(self.requests('play'),[])
        self.assertEqual(self.errors, [])

    def test_playlist_link_and_pagination(self):
        self.connect()
        self.page.locator('#playlists-btn').click()
        field = self.page.locator('#playlist-link-input')
        field.fill('https://example.org/playlist/' + PLAYLIST_ID)
        self.page.locator('#playlist-link-open').click()
        self.assertEqual(self.requests('get-playlist-tracks'), [])
        self.assertTrue(self.page.locator('#playlist-link-error').inner_text().strip())
        field.fill(PLAYLIST_URL + '?si=example')
        self.page.locator('#playlist-link-open').click()
        m = self.wait_for('get-playlist-tracks')
        self.assertEqual((m['playlistId'], m['offset'], m['limit']), (PLAYLIST_ID, 0, 20))
        self.assertEqual(self.page.locator('#playlist-source').get_attribute('href'), PLAYLIST_URL)
        self.assertTrue(self.page.locator('#playlist-source .brandmark:visible').is_visible())
        self.reply_playlist_page(m, [track(TRACK_ID, 'Fixture Track')], total=21, next_offset=20)
        self.assertIn('Fixture Track',self.page.locator('#playlist-items').inner_text())
        self.page.locator('#playlist-next').click()
        self.assertEqual(self.wait_for('get-playlist-tracks',2)['offset'],20)
        self.assertEqual(self.errors,[])

    def open_playlist(self):
        self.connect()
        self.page.locator('#playlists-btn').click()
        self.page.locator('#playlist-link-input').fill(PLAYLIST_URL)
        self.page.locator('#playlist-link-open').click()
        return self.wait_for('get-playlist-tracks')

    def reply_playlist_page(self, request, items, *, total, next_offset=None):
        next_url = PLAYLIST_API_URL + f'?offset={next_offset}&limit=20' if next_offset is not None else None
        page = {'items':[{'item': item} for item in items], 'next': next_url,
                'total':total, 'offset':request['offset'], 'limit':20}
        self.send({'type':'playlist-tracks','data':{'playlistId':request['playlistId'],
                   'offset':request['offset'], 'seq':request['seq'], 'items':page}})

    def test_playlist_page_actions_restore_keyboard_focus(self):
        first = self.open_playlist()
        self.reply_playlist_page(first, [track(TRACK_ID, 'First')] * 20, total=21, next_offset=20)
        self.page.locator('#playlist-next').press('Enter')
        last = self.wait_for('get-playlist-tracks', 2)
        self.send({'type':'playlist-tracks','data':{'playlistId':last['playlistId'],
                   'offset':last['offset'], 'seq':last['seq'], 'error':'Temporary quota limit'}})
        self.assertEqual(self.page.evaluate('document.activeElement.id'), 'playlist-retry')
        self.page.keyboard.press('Enter')
        retry = self.wait_for('get-playlist-tracks', 3)
        self.assertEqual(retry['offset'], 20)
        self.reply_playlist_page(retry, [track(TRACK_ID, 'Last')], total=21)
        self.assertEqual(self.page.evaluate('document.activeElement.id'), 'playlist-prev')
        self.page.keyboard.press('Enter')
        previous = self.wait_for('get-playlist-tracks', 4)
        self.assertEqual(previous['offset'], 0)
        self.reply_playlist_page(previous, [track(TRACK_ID, 'First')] * 20, total=21, next_offset=20)
        self.assertEqual(self.page.evaluate('document.activeElement.id'), 'playlist-next')
        self.assertEqual(self.errors, [])

    def test_a_repeated_track_starts_at_the_selected_playlist_position(self):
        first = self.open_playlist()
        repeated = track(TRACK_ID, 'Repeated track')
        self.reply_playlist_page(first, [repeated] + [None] * 19, total=22, next_offset=20)
        self.page.locator('#playlist-next').click()
        last = self.wait_for('get-playlist-tracks', 2)
        self.reply_playlist_page(last, [None, repeated], total=22)
        self.page.locator('button.pl-track').click()
        play = self.wait_for('play')
        self.assertEqual(play['contextUri'], 'spotify:playlist:' + PLAYLIST_ID)
        self.assertEqual(play['offset'], {'position':21})
        self.assertEqual(self.errors, [])

    def test_playlist_play_all_remains_available_on_an_episode_page(self):
        first = self.open_playlist()
        self.reply_playlist_page(first, [track(TRACK_ID, 'First')] * 20, total=21, next_offset=20)
        self.page.locator('#playlist-next').click()
        last = self.wait_for('get-playlist-tracks', 2)
        self.reply_playlist_page(last, [dict(EPISODE, uri='spotify:episode:'+EPISODE['id'])], total=21)
        self.assertTrue(self.page.locator('#playlist-items a[href^="https://open.spotify.com/episode/"]').is_visible())
        play_all = self.page.locator('#playlist-play')
        self.assertTrue(play_all.is_enabled())
        play_all.click()
        self.assertEqual(self.wait_for('play-playlist')['contextUri'], 'spotify:playlist:' + PLAYLIST_ID)
        self.assertEqual(self.errors, [])

    def test_empty_playlist_cannot_start_context_playback(self):
        first = self.open_playlist()
        self.reply_playlist_page(first, [], total=0)
        self.assertTrue(self.page.locator('#playlist-play').is_disabled())
        self.assertEqual(self.requests('play-playlist'), [])
        self.assertEqual(self.errors, [])

    def test_artist_browse_and_back(self):
        self.connect()
        self.page.locator('#search-btn').click()
        self.page.locator('#search-input').fill('Glass Harbour')
        query = self.wait_for('search')
        self.send({'type':'search-results','seq':query['seq'],'data':{'artists':{'items':[ARTIST]}}})
        self.page.locator('button.artist-browse').click()
        m = self.wait_for('get-artist-releases')
        self.assertEqual((m['artistId'],m['offset']), (ARTIST['id'],0))
        self.send({'type':'artist-releases','artistId':m['artistId'],'offset':0,'seq':m['seq'],'data':{
            'items':[{'id':'6rqhFgbbKwnb9MLmUQDhG6','name':'Fixture Album','group':'album','releaseDate':'2025-03-01'}],
            'nextOffset':10}})
        self.assertIn('Fixture Album',self.page.locator('#artist-releases-list').inner_text())
        self.page.locator('#artist-releases-more').click()
        self.assertEqual(self.wait_for('get-artist-releases',2)['offset'],10)
        self.page.locator('#settings-back').click()
        self.assertEqual(self.page.locator('#search-input').input_value(),'Glass Harbour')
        self.assertTrue(self.page.locator('button.artist-browse').is_visible())
        self.assertEqual(self.requests('play'), [])
        self.assertEqual(self.errors, [])

    def test_existing_themes_and_popup_width(self):
        self.connect()
        self.assertEqual(self.page.locator('[data-theme-value]').count(),7)
        self.assertEqual(round(self.page.locator('body').bounding_box()['width']),500)
        self.assertEqual(self.errors, [])

if __name__ == '__main__': unittest.main(verbosity=2)
