"""Run with: CHROMIUM=/path/to/chromium python tests/dashboard_browser.py (offline)."""
import json
import os
import shutil
import unittest
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from popup_browser import ART, FIXTURE, ROOT, THEMES, playing, track


class Dashboard(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        assert (ROOT / 'dashboard/dashboard.html').is_file(), 'Missing the full-page dashboard'
        cls.pw = sync_playwright().start()
        exe = os.environ.get('CHROMIUM') or shutil.which('chromium') or shutil.which('google-chrome')
        cls.browser = cls.pw.chromium.launch(executable_path=exe, args=['--no-sandbox'])

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.pw.stop()

    def setUp(self):
        self.ctx = self.browser.new_context(viewport={'width': 1280, 'height': 800}, service_workers='block')
        self.addCleanup(self.ctx.close)
        self.ctx.add_init_script(FIXTURE + """
        window.themeListeners = [];
        chrome.storage.onChanged = {addListener(f) {themeListeners.push(f)}};
        chrome.storage.local.set({theme:'night-drive'});
        window.seenRequests = [];
        window.csp = []; addEventListener('securitypolicyviolation', e=>csp.push(e.violatedDirective));
        """)
        self.errors, self.unexpected = [], []
        csp = json.loads((ROOT / 'manifest.json').read_text())['content_security_policy']['extension_pages']
        def serve(route):
            u = urlsplit(route.request.url)
            if (u.hostname, u.path) == ('i.scdn.co', '/image/fixture'):
                return route.fulfill(content_type='image/svg+xml', body=ART)
            if u.hostname != 'fixture.invalid':
                self.unexpected.append(route.request.url)
                return route.abort()
            f = (ROOT / u.path.lstrip('/')).resolve()
            if ROOT not in f.parents or not f.is_file():
                return route.fulfill(status=404)
            mime = {'.html':'text/html', '.js':'application/javascript', '.css':'text/css', '.svg':'image/svg+xml', '.png':'image/png'}
            route.fulfill(content_type=mime[f.suffix], body=f.read_bytes(), headers={'Content-Security-Policy': csp})
        self.ctx.route('**/*', serve)
        self.page = self.ctx.new_page()
        self.page.on('pageerror', lambda error: self.errors.append(str(error)))
        self.page.set_default_timeout(2000)
        self.page.goto('https://fixture.invalid/dashboard/dashboard.html')
        self.assertEqual(self.page.evaluate('ports.map(p=>p.name)'), ['shardtune-popup'])
        self.assertEqual(self.actions(), [{'action':'get-state'}])

    def tearDown(self):
        self.assertEqual(self.errors, [])
        self.assertEqual(self.unexpected, [])
        self.assertEqual(self.page.evaluate('csp'), [])

    def reply(self, message):
        self.page.evaluate('m=>reply(m)', message)

    def actions(self):
        return self.page.evaluate('sent')

    def button(self, name):
        return self.page.get_by_role('button', name=name, exact=True)

    def connect(self):
        self.reply({'type':'auth-success'})
        self.reply(playing(track('abc', 'Long Way Home')))

    def test_visible_player_and_only_explicit_writes(self):
        self.connect()
        expect(self.page.get_by_role('link', name='Long Way Home', exact=True)).to_have_attribute('href','https://open.spotify.com/track/abc')
        expect(self.page.get_by_text('Studio speakers',exact=True)).to_be_visible()
        expect(self.page.locator('#elapsed')).to_have_text('1:12')
        expect(self.page.locator('#duration')).to_have_text('3:37')
        self.assertEqual([m['action'] for m in self.actions()], ['get-state'])
        self.button('Pause').click(); self.button('Next track').click(); self.button('Previous track').click()
        self.assertEqual([m['action'] for m in self.actions()[1:]], ['pause','next','previous'])
        slider = self.page.get_by_role('slider',name='Seek position')
        slider.evaluate("e=>{e.value=90000; e.dispatchEvent(new Event('change'))}")
        self.assertEqual(self.actions()[-1]['positionMs'],90000)
        self.reply({'type':'error','action':'seek','status':403,'reason':'PREMIUM_REQUIRED','requestId':self.actions()[-1].get('requestId')})
        expect(self.page.get_by_role('status').filter(has_text='Premium').first).to_be_visible()
        p = playing(track('other','Restricted track')); p['data']['actions']['disallows']={'pausing':True,'skipping_next':True,'seeking':True}
        self.reply(p)
        expect(self.button('Pause')).to_be_disabled(); expect(self.button('Next track')).to_be_disabled(); expect(slider).to_be_disabled()

    def test_lists_are_opt_in_ordered_and_account_scoped(self):
        self.connect(); self.button('Load queue').click(); q = self.actions()[-1]
        self.assertEqual(q['action'],'get-queue'); self.assertFalse(q.get('force'))
        self.reply({'type':'queue','requestId':q['requestId'],'data':{'queue':[track('x','First'),track('y','Second'),None]}})
        rows = self.page.locator('#queue-rows li'); self.assertEqual(rows.count(),3)
        expect(rows.nth(0)).to_contain_text('First'); expect(rows.nth(1)).to_contain_text('Second'); expect(rows.nth(2)).to_contain_text('Unavailable')
        self.button('Refresh queue').click(); q2 = self.actions()[-1]; self.assertTrue(q2['force'])
        self.button('Load devices').click(); d = self.actions()[-1]; self.assertEqual(d['action'],'get-devices'); self.assertFalse(d.get('force'))
        self.reply({'type':'devices','requestId':d['requestId'],'data':{'devices':[
            {'id':'desk','name':'Studio speakers','type':'Speaker','is_active':True},
            {'id':'restricted','name':'Other speaker','is_restricted':True}, {'id':'phone','name':'Phone','type':'Smartphone'}]}})
        expect(self.page.locator('#device-rows')).to_contain_text('Current device')
        self.assertEqual(self.page.locator('#device-rows button:enabled').count(),1)
        self.button('Play on Phone').click(); self.assertEqual(self.actions()[-1]['deviceId'],'phone'); self.assertEqual(self.actions()[-1]['action'],'transfer')
        self.reply({'type':'auth-required'})
        self.reply({'type':'queue','requestId':q2['requestId'],'data':{'queue':[track('late','Private queue')]}})
        self.reply({'type':'devices','requestId':d['requestId'],'data':{'devices':[{'name':'Private device'}]}})
        self.reply(playing(track('x','Private song')))
        for old in ['Private queue','Private device','Private song','Studio speakers','Long Way Home','First','Phone']:
            self.assertNotIn(old,self.page.locator('body').inner_text())
        expect(self.page.get_by_role('link',name='Open ShardTune setup')).to_have_attribute('href','../popup/popup.html')
        expect(self.button('Load queue')).to_be_disabled(); expect(self.button('Load devices')).to_be_disabled()

    def test_bad_links_unknown_position_and_unavailable_states(self):
        unsafe = track('x','<not markup>'); unsafe['uri']='not-a-uri'; unsafe['external_urls']['spotify']='https://example.invalid/'; unsafe['album']['images']=[{'url':'https://untrusted.invalid/x'}]
        self.reply({'type':'auth-success'}); state = playing(unsafe); state['data']['progress_ms']=None; self.reply(state)
        expect(self.page.get_by_text('<not markup>',exact=True)).to_be_visible()
        self.assertEqual(self.page.locator('a[href*="example.invalid"], img[src*="untrusted.invalid"]').count(),0)
        expect(self.page.locator('#elapsed')).to_have_text('–:––'); expect(self.page.get_by_role('slider',name='Seek position')).to_be_disabled()
        self.reply({'type':'error','action':'get-state','status':403,'reason':'USER_NOT_REGISTERED'})
        expect(self.page.locator('#player-status')).to_contain_text('allowlist')
        expect(self.button('Play')).to_be_disabled(); self.assertNotIn('<not markup>',self.page.locator('body').inner_text())
        self.button('Refresh playback').click(); self.assertTrue(self.actions()[-1]['force'])
        self.reply({'type':'state','data':None}); expect(self.page.locator('#song-title')).to_have_text('Nothing playing')
        self.button('Load devices').click(); d=self.actions()[-1]
        self.reply({'type':'devices','requestId':d['requestId'],'data':{'devices':[]}})
        expect(self.page.locator('#device-note')).to_contain_text('No devices')
        self.connect(); self.button('Load queue').click(); q=self.actions()[-1]
        self.reply({'type':'error','action':'get-queue','requestId':q['requestId'],'status':429,'retryAt':4102444800000}); expect(self.page.locator('#queue-note')).to_contain_text('rate limit')
        expect(self.button('Refresh queue')).to_be_disabled()

    def test_stale_responses_after_track_change_or_hiding_and_no_auto_quota_retry(self):
        self.connect(); self.button('Load queue').click(); q=self.actions()[-1]
        self.reply(playing(track('another','Next item')))
        self.reply({'type':'queue','requestId':q['requestId'],'data':{'queue':[track('z','Wrong timeline')]}})
        self.assertNotIn('Wrong timeline',self.page.locator('body').inner_text())
        self.page.evaluate("""() => { window.v='visible'; Object.defineProperty(document,'visibilityState',{get:()=>v});
          window.vis = x=>{window.v=x; document.dispatchEvent(new Event('visibilitychange'))};
          window.disconnected=[]; ports[0].onDisconnect.addListener(()=>disconnected.push(0)); vis('hidden'); }""")
        self.assertEqual(self.page.evaluate('disconnected'),[0]); self.assertNotIn('Next item',self.page.locator('body').inner_text())
        self.page.evaluate("vis('visible')"); self.assertEqual(len(self.actions()),3)
        self.page.evaluate("m=>ports[0].onMessage.fire(m)",playing(track('late','Old connection')))
        self.assertNotIn('Old connection',self.page.locator('body').inner_text())
        self.connect(); self.reply({'type':'error','action':'get-state','status':429,'reason':'QUOTA_EXCEEDED','automaticPaused':True})
        n=len(self.actions()); self.page.evaluate("()=>{vis('hidden');vis('visible')}")
        self.assertEqual(len(self.actions()),n)
        self.button('Refresh playback').click(); self.assertEqual(len(self.actions()),n+1)

    def test_worker_eviction_resubscribes_only_while_visible_without_replaying_commands(self):
        self.connect(); self.button('Next track').click()
        self.page.evaluate("ports[0].onDisconnect.fire()")
        self.assertNotIn('Long Way Home', self.page.locator('body').inner_text())
        self.page.wait_for_timeout(1100)
        self.assertEqual(self.page.evaluate('ports.length'),2)
        self.assertEqual([m['action'] for m in self.actions()],['get-state','next','get-state'])
        self.page.evaluate("""() => { ports[1].onDisconnect.fire(); Object.defineProperty(document,'visibilityState',{get:()=>'hidden'});
          document.dispatchEvent(new Event('visibilitychange')); }""")
        self.page.wait_for_timeout(1100)
        self.assertEqual(self.page.evaluate('ports.length'),2)

    def test_reopened_dashboard_resumes_ordinary_rate_limit_once_after_retry_after(self):
        self.connect()
        self.reply({'type':'error','action':'get-state','code':'rate_limited','status':429,'retryAt':self.page.evaluate('Date.now()+800')})
        self.page.evaluate("""() => { window.v='hidden'; Object.defineProperty(document,'visibilityState',{get:()=>v});
          document.dispatchEvent(new Event('visibilitychange')); v='visible'; document.dispatchEvent(new Event('visibilitychange')); }""")
        self.assertEqual(len(self.actions()),1)
        self.page.wait_for_timeout(1200)
        self.assertEqual(self.actions(),[{'action':'get-state'},{'action':'get-state'}])

    def test_artwork_replaces_its_placeholder_and_stays_square(self):
        self.connect(); expect(self.page.locator('#cover')).to_be_visible()
        expect(self.page.locator('#art-placeholder')).to_be_hidden()
        box=self.page.locator('.sleeve').bounding_box(); self.assertAlmostEqual(box['width'],box['height'],delta=1)
        self.reply({'type':'state','data':None})
        expect(self.page.locator('#art-placeholder')).to_be_visible()

    def test_friends_help_and_responsive_saved_themes(self):
        self.connect()
        expect(self.page.get_by_role('heading',name='Friend Status')).to_be_visible()
        expect(self.page.locator('#friends')).to_contain_text('Spotify Personal')
        expect(self.page.get_by_role('link',name='How to view live activity in Spotify')).to_have_attribute('href','https://support.spotify.com/us/article/listening-activity/')
        expect(self.page.locator('html')).to_have_attribute('data-theme','night-drive')
        for theme in THEMES:
            self.page.evaluate("t=>themeListeners.forEach(f=>f({theme:{newValue:t}},'local'))",theme)
            expect(self.page.locator('html')).to_have_attribute('data-theme',theme)
            for w in (320,500,1280):
                self.page.set_viewport_size({'width':w,'height':820})
                self.assertLessEqual(self.page.evaluate('document.documentElement.scrollWidth'),w,(theme,w))
                self.assertEqual(self.page.evaluate('Math.round(document.body.getBoundingClientRect().width)'),w,(theme,w))
        self.assertEqual([m['action'] for m in self.actions()], ['get-state'])


if __name__ == '__main__':
    unittest.main(verbosity=2)
