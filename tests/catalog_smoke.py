import unittest
from catalog_fixture import Popup, track

ARTIST = {'type':'artist','id':'1S74b33a2GLFlky2CyPPxv','name':'Glass Harbour','uri':'spotify:artist:1S74b33a2GLFlky2CyPPxv','images':[]}
SHOW = {'type':'show','id':'1S74b33a2GLFlky2CyPPxv','name':'Fictional Podcast','publisher':'Fixture Network','images':[]}
EPISODE = {'type':'episode','id':'6rqhFgbbKwnb9MLmUQDhG6','name':'Fixture Episode','duration_ms':132000,'images':[]}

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
        field.fill('https://example.org/playlist/1S74b33a2GLFlky2CyPPxv')
        self.page.locator('#playlist-link-open').click()
        self.assertEqual(self.requests('get-playlist-tracks'), [])
        self.assertTrue(self.page.locator('#playlist-link-error').inner_text().strip())
        playlist_id = '1S74b33a2GLFlky2CyPPxv'
        field.fill(f'https://open.spotify.com/playlist/{playlist_id}?si=example')
        self.page.locator('#playlist-link-open').click()
        m = self.wait_for('get-playlist-tracks')
        self.assertEqual((m['playlistId'], m['offset'], m['limit']), (playlist_id, 0, 50))
        self.assertEqual(self.page.locator('#playlist-source').get_attribute('href'),
                         'https://open.spotify.com/playlist/' + playlist_id)
        self.assertTrue(self.page.locator('#playlist-source .brandmark:visible').is_visible())
        page = {'items':[{'item':track('6rqhFgbbKwnb9MLmUQDhG6','Fixture Track')}] + [{'item':None}]*49,
                'next': 'https://api.spotify.com/v1/playlists/example/items?offset=50', 'total':51,
                'offset':0, 'limit':50}
        self.send({'type':'playlist-tracks','data':{'playlistId':playlist_id,'offset':m['offset'],
                   'seq':m['seq'],'contextUri':'spotify:playlist:'+playlist_id,'items':page}})
        self.assertIn('Fixture Track',self.page.locator('#playlist-items').inner_text())
        self.page.locator('#playlist-next').click()
        self.assertEqual(self.wait_for('get-playlist-tracks',2)['offset'],50)
        self.assertEqual(self.errors,[])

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
