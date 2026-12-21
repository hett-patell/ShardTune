"""Artist discography pagination and reconnect tested with an offline Chromium popup."""
import unittest

from catalog_fixture import Popup

ARTIST = {
    'type': 'artist', 'id': '1S74b33a2GLFlky2CyPPxv', 'name': 'Glass Harbour',
    'uri': 'spotify:artist:1S74b33a2GLFlky2CyPPxv', 'images': [],
}
ARTIST_URL = 'https://open.spotify.com/artist/' + ARTIST['id']


def releases(start, count):
    return [
        {'id': 'A' * 20 + f'{i:02}', 'name': f'Release {i}', 'group': 'album'}
        for i in range(start, start + count)
    ]


class ArtistPagination(Popup):
    def browse_artist(self):
        self.connect()
        self.page.locator('#search-btn').click()
        self.page.locator('#search-input').fill('Glass Harbour')
        search = self.wait_for('search')
        self.send({'type': 'search-results', 'seq': search['seq'], 'data': {'artists': {'items': [ARTIST]}}})
        self.page.get_by_role('button', name='Browse releases by Glass Harbour').click()
        return self.wait_for('get-artist-releases')

    @staticmethod
    def reply(request, **response):
        return {'type': 'artist-releases',
                **{key: request[key] for key in ('artistId', 'offset', 'seq')}, **response}

    def page_of_releases(self, request, first, count, next_offset=None):
        self.send(self.reply(request, data={'items': releases(first, count), 'nextOffset': next_offset}))

    def active_element(self):
        return self.page.evaluate('document.activeElement.id || document.activeElement.tagName')

    def test_keyboard_focus_survives_loading_error_and_last_page(self):
        self.page_of_releases(self.browse_artist(), 0, 1, 10)
        self.page.locator('#artist-releases-more').focus()
        self.page.keyboard.press('Enter')
        pending = self.wait_for('get-artist-releases', 2)
        self.assertEqual(self.active_element(), 'artist-releases-more')
        self.page.keyboard.press('Enter')
        self.assertEqual(len(self.requests('get-artist-releases')), 2)

        self.send(self.reply(pending, error='Spotify asked us to wait.'))
        self.assertEqual(self.active_element(), 'artist-releases-more')
        self.assertEqual(self.page.locator('#artist-releases-more').inner_text(), 'Retry')
        self.page.keyboard.press('Enter')
        retry = self.wait_for('get-artist-releases', 3)
        self.assertEqual(retry['offset'], pending['offset'])
        self.assertNotEqual(retry['seq'], pending['seq'])
        self.page_of_releases(retry, 1, 1)
        self.assertEqual(self.active_element(), 'artist-releases-continue')
        self.assertEqual(self.page.locator('#artist-releases-continue').get_attribute('href'), ARTIST_URL)
        self.assertEqual(self.errors, [])

    def test_long_discography_is_bounded_and_continues_in_spotify(self):
        self.page_of_releases(self.browse_artist(), 0, 10, 10)
        self.page.locator('#artist-releases-more').click()
        second = self.wait_for('get-artist-releases', 2)
        self.page_of_releases(second, 10, 10, 20)
        rows = self.page.locator('#artist-releases-list a')
        self.assertEqual(rows.count(), 20)
        self.assertTrue(self.page.locator('#artist-releases-more').is_hidden())
        link = self.page.locator('#artist-releases-continue')
        self.assertTrue(link.is_visible())
        self.assertEqual(link.get_attribute('href'), ARTIST_URL)
        self.assertIn('More releases', self.page.locator('#artist-releases-status').inner_text())
        self.assertEqual(len(self.requests('get-artist-releases')), 2)
        self.assertEqual(self.errors, [])

    def test_disconnect_clears_artist_data_and_keeps_the_search_query(self):
        self.page_of_releases(self.browse_artist(), 0, 1, 10)
        self.page.locator('#artist-releases-more').click()
        pending = self.wait_for('get-artist-releases', 2)
        self.page.evaluate('window.ports.at(-1).disconnect()')
        self.assertTrue(self.page.locator('#sheet').is_visible())
        self.assertEqual(self.page.locator('#search-input').input_value(), 'Glass Harbour')
        self.assertEqual(self.active_element(), 'search-input')
        self.assertIn('Connection lost', self.page.locator('#music-search-results').inner_text())
        self.assertEqual(self.page.locator('#artist-releases-list a, .artist-browse').count(), 0)

        self.wait_until('window.ports.length === 2')
        self.page.evaluate('msg => window.ports[0].onMessage.fire(msg)',
                           self.reply(pending, data={'items': releases(1, 1), 'nextOffset': None}))
        self.assertEqual(self.page.locator('#artist-releases-list a').count(), 0)
        self.send({'type': 'auth-success'})
        self.page.locator('#search-input').fill('Glass Harbour ')
        self.assertEqual(self.wait_for('search', 2)['query'], 'Glass Harbour')
        self.send({'type': 'auth-required'})
        self.assertTrue(self.page.locator('#sheet').is_hidden())
        self.assertEqual(self.page.locator('#search-input').input_value(), '')
        self.assertEqual(self.errors, [])


if __name__ == '__main__':
    unittest.main(verbosity=2)
