"""Offline, end-to-end test of an unpacked MV3 extension (real worker, ports, storage, alarms and popup).

CHROMIUM=/path/to/chrome python tests/extension_smoke.py
Use full Chromium or Chrome for Testing (not chrome-headless-shell or branded Google Chrome).
Requires Python Playwright.
Optionally set SHARDTUNE_EXTENSION to the extracted runtime package to test that instead.
Only outbound Spotify HTTP responses/album art and the authorization page are substituted.
There are no real credentials; the throwaway browser also blocks DNS and uses a dead proxy.
"""
import base64
import hashlib
import html
import os
from pathlib import Path
import re
import shutil
from tempfile import TemporaryDirectory
from urllib.parse import parse_qs, urlencode, urlsplit

from playwright.sync_api import TimeoutError as PlaywrightTimeoutError, expect, sync_playwright

ROOT = Path(os.environ.get('SHARDTUNE_EXTENSION', Path(__file__).resolve().parents[1])).resolve()
CLIENT = '0123456789abcdeffedcba9876543210'
REDIRECT = 'http://127.0.0.1:43827/spotify/callback'
LEGACY = {'peakHours': [7, 2], 'musicMemory': {'saved': True}, 'streak': {'count': 8}}
ART = 'https://i.scdn.co/image/shardtune-offline-fixture'
IMAGE = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="#186457"/></svg>'
THEME_CHOICES = (
    ('default', 'Default'), ('editorial-light', 'Editorial Light'), ('editorial-dark', 'Editorial Dark'),
    ('terminal', 'Terminal'), ('signal-deck', 'Signal Deck'), ('record-sleeve', 'Record Sleeve'), ('night-drive', 'Night Drive'),
)

# No production code imports this test. Replace the worker's network boundary, not its
# Chrome APIs: auth code exchange, redirects, message routing, and actual UI must all work.
MOCK_HTTP = r"""(art) => {
  const S = globalThis.fixture = {calls: [], unexpected: [], playing:true, device:'desktop'};
  const artist = {name:'Fixture Artist', type:'artist', id:'a'.repeat(22),
    external_urls:{spotify:'https://open.spotify.com/artist/'+'a'.repeat(22)}};
  const track = (id, name) => ({id:id.repeat(22), type:'track', name,
    uri:'spotify:track:'+id.repeat(22), artists:[artist],
    external_urls:{spotify:'https://open.spotify.com/track/'+id.repeat(22)},
    album:{id:'b'.repeat(22),name:'Fixture Album',artists:[artist],images:[{url:art,width:80,height:80}]},
    duration_ms:180000, explicit:false, is_local:false, is_playable:true});
  const song = track('1','Mock Signal'), queued = track('2','Quiet Harbour'), result = track('3','Packet Radio');
  const devices = () => [
    {id:'desktop',name:'Fixture desktop',type:'Computer'},
    {id:'phones',name:'Fixture headphones',type:'Speaker'}
  ].map(d=>({...d, is_active:d.id===S.device,is_restricted:false,is_private_session:false,volume_percent:54,supports_volume:true}));
  const empty = () => new Response(null,{status:204});
  globalThis.fetch = async (input, init) => {
    const req = new Request(input,init), u = new URL(req.url);
    const route = req.method+' '+u.pathname;
    S.calls.push(route);
    if (u.origin === 'https://accounts.spotify.com' && route === 'POST /api/token') {
      const q = new URLSearchParams(await req.text());
      // Synthetic only; the verifier never leaves this throwaway browser.
      S.exchange = Object.fromEntries(['client_id','code','redirect_uri','grant_type','code_verifier'].map(k=>[k,q.get(k)]));
      return Response.json({access_token:'smoke-a',refresh_token:'smoke-r',expires_in:3600,token_type:'Bearer'});
    }
    if (u.origin === 'https://api.spotify.com' && req.headers.get('authorization') === 'Bearer smoke-a') {
      switch(route) {
        case 'GET /v1/me/player': return Response.json({item:song, device:devices().find(d=>d.is_active),
          actions:{disallows:{}},is_playing:S.playing,progress_ms:20000,shuffle_state:false,repeat_state:'off',
          currently_playing_type:'track',timestamp:Date.now(),context:null});
        case 'GET /v1/me/player/queue': return Response.json({currently_playing:song,queue:[queued]});
        case 'GET /v1/me/player/devices': return Response.json({devices:devices()});
        case 'GET /v1/me/library/contains': return Response.json([false]);
        case 'GET /v1/search': if (u.searchParams.get('q') === 'radio') return Response.json({
          tracks:{items:[result],total:1,next:null}, artists:{items:[],total:0,next:null}}); break;
        case 'PUT /v1/me/player': { const b=await req.json(); const id=b.device_ids?.[0];
          if (id!=='phones') break; S.device=id; return empty(); }
        case 'PUT /v1/me/player/pause': S.playing=false; return empty();
      }
    }
    S.unexpected.push(route); return Response.json({error:{message:'Unhandled offline fixture'}},{status:501});
  };
}"""


def run():
    with TemporaryDirectory(prefix='shardtune-smoke-') as profile, sync_playwright() as pw:
        bundled = Path(pw.chromium.executable_path)
        exe = os.environ.get('CHROMIUM') or (str(bundled) if bundled.is_file() else shutil.which('chromium'))
        ctx = pw.chromium.launch_persistent_context(profile, executable_path=exe, headless=True,
            ignore_default_args=['--disable-extensions'], args=[
                f'--disable-extensions-except={ROOT}', f'--load-extension={ROOT}', '--no-first-run',
                '--disable-background-networking', '--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND',
                '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=<-loopback>'],
            viewport={'width': 400, 'height': 600})
        try:
            ctx.set_default_timeout(6_000)
            unexpected, auth, js_errors, console_errors = [], {}, [], []
            def route_http(route):
                u = urlsplit(route.request.url)
                if u.scheme == 'https' and u.netloc == 'accounts.spotify.com' and u.path == '/authorize':
                    auth.update({k:v[0] for k,v in parse_qs(u.query).items()})
                    dest = REDIRECT + '?' + urlencode({'code':'smoke-code','state':auth.get('state','')})
                    return route.fulfill(content_type='text/html', body=(
                        '<!doctype html><title>Offline mock approval</title>'
                        f'<a href="{html.escape(dest,quote=True)}">Approve fixture account</a>'))
                if u.scheme == 'http' and u.netloc == '127.0.0.1:43827' and u.path == '/spotify/callback':
                    return route.fulfill(content_type='text/plain', body='Mock callback only')
                if route.request.url == ART:
                    return route.fulfill(content_type='image/svg+xml', body=IMAGE)
                unexpected.append(f'{route.request.method} {u.scheme}://{u.netloc}{u.path}')
                return route.abort('blockedbyclient')
            ctx.route(re.compile(r'^https?://'), route_http)
            workers = [w for w in ctx.service_workers if w.url.startswith('chrome-extension://')]
            try:
                worker = workers[0] if workers else ctx.wait_for_event('serviceworker', timeout=12_000)
            except PlaywrightTimeoutError as exc:
                raise RuntimeError('No unpacked MV3 service worker started. Use full Chromium or Chrome for '
                                   'Testing, not chrome-headless-shell; also check manifest/worker startup errors.') from exc
            assert worker.evaluate("chrome.runtime.getManifest().name") == 'ShardTune'
            popup_url = worker.evaluate("chrome.runtime.getURL(chrome.runtime.getManifest().action.default_popup)")
            worker.evaluate(MOCK_HTTP, ART)
            worker.evaluate('(s) => chrome.storage.local.set(s)', LEGACY)
            ctx.add_init_script("""globalThis.cspReports=[]; addEventListener('securitypolicyviolation',
                e=>globalThis.cspReports.push(e.violatedDirective+': '+e.blockedURI));""")
            def open_popup():
                tab = ctx.new_page()
                tab.on('pageerror', lambda exc: js_errors.append(str(exc)))
                tab.on('console', lambda msg: console_errors.append(msg.text) if msg.type == 'error' else None)
                tab.goto(popup_url)
                return tab
            page = open_popup()
            expect(page.locator('#auth-screen')).to_be_visible()
            assert worker.evaluate('fixture.calls') == [], 'signed-out launch made a request'
            page.locator('#client-id-input').fill(CLIENT)
            page.locator('#save-id-btn').click()
            expect(page.locator('#auth-btn')).to_be_visible()
            with ctx.expect_page() as opened:
                page.locator('#auth-btn').click()
            authorizer = opened.value
            approve = authorizer.get_by_role('link',name='Approve fixture account')
            expect(approve).to_be_visible()
            assert auth.get('client_id') == CLIENT and auth.get('redirect_uri') == REDIRECT and auth.get('state')
            assert auth.get('response_type') == 'code' and auth.get('code_challenge_method') == 'S256'
            approve.click(no_wait_after=True)
            page.bring_to_front()
            expect(page.locator('#track-name')).to_have_text('Mock Signal',timeout=10_000)
            exchange = worker.evaluate('fixture.exchange')
            challenge = base64.urlsafe_b64encode(hashlib.sha256(exchange['code_verifier'].encode()).digest()).decode().rstrip('=')
            assert challenge == auth['code_challenge'] and exchange['code'] == 'smoke-code'
            assert exchange['client_id'] == CLIENT and exchange['redirect_uri'] == REDIRECT and exchange['grant_type'] == 'authorization_code'
            expect(page.locator('#queue-list')).to_contain_text('Quiet Harbour')
            calls = worker.evaluate('fixture.calls')
            assert calls.count('GET /v1/me/player/queue') == 1
            assert not {'GET /v1/me/playlists','GET /v1/me/player/devices','GET /v1/search','GET /v1/me'}.intersection(calls), calls
            print('PASS real unpacked popup, cold sign-in, mock PKCE exchange, player and one ordered queue read')

            page.locator('#device-trigger').click()
            page.locator('#device-dropdown').get_by_text('Fixture headphones',exact=True).click()
            expect(page.locator('#device-label')).to_have_text('Fixture headphones')
            page.locator('#play-btn').click()
            expect(page.locator('#play-btn')).to_have_accessible_name(re.compile(r'^Play$',re.I))
            calls = worker.evaluate('fixture.calls')
            assert calls.count('PUT /v1/me/player') == calls.count('PUT /v1/me/player/pause') == 1, calls
            page.locator('#search-btn').click()
            page.locator('#search-input').fill('radio')
            expect(page.locator('#search-results')).to_contain_text('Packet Radio')
            page.keyboard.press('Escape')
            # Use a fresh extension document for each round trip, not a DOM kept alive in Settings.
            for key, name in THEME_CHOICES:
                page.locator('#settings-btn').click()
                picker = page.get_by_role('group', name='Color theme')
                expect(picker.get_by_role('button')).to_have_count(len(THEME_CHOICES))
                choice = picker.get_by_role('button', name=name, exact=True)
                choice.click()
                expect(choice).to_have_attribute('aria-pressed', 'true')
                expect(page.locator('html')).to_have_attribute('data-theme', key)
                assert page.evaluate('globalThis.cspReports') == []
                page.close()
                page = open_popup()
                expect(page.locator('html')).to_have_attribute('data-theme', key)
                # The picker is closed but its state must already be restored from the profile.
                selected = page.locator('[data-theme-value][aria-pressed="true"]')
                expect(selected).to_have_count(1)
                expect(selected).to_have_attribute('data-theme-value', key)
                assert worker.evaluate("chrome.storage.local.get('theme').then(x=>x.theme)") == key
            page.locator('#sleep-btn').click()
            page.locator('#sleep-dropdown [data-minutes="15"]').click()
            expect(page.locator('#sleep-countdown')).not_to_have_text('')
            assert worker.evaluate("(async()=>!!(await chrome.alarms.get('shardtune-sleep')))()")
            print('PASS device transfer, pause, search, all seven themes across popup closure and real sleep alarm')

            assert worker.evaluate('(keys)=>chrome.storage.local.get(keys)', list(LEGACY)) == LEGACY
            assert not unexpected and not worker.evaluate('fixture.unexpected'), (unexpected,worker.evaluate('fixture.unexpected'))
            assert not js_errors and not console_errors, (js_errors,console_errors)
            assert page.evaluate('globalThis.cspReports') == []
            # Launch the real extension route using the same control as the toolbar popup.
            with ctx.expect_page() as launched:
                page.get_by_role('button', name='Open dashboard', exact=True).click()
            dashboard = launched.value
            dashboard.wait_for_url('**/dashboard/dashboard.html')
            expect(dashboard.get_by_role('heading', name='Friend Status', exact=True)).to_be_visible()
            expect(dashboard.get_by_text('Mock Signal', exact=True).first).to_be_visible()
            assert dashboard.evaluate('globalThis.cspReports') == []
            assert not unexpected and not worker.evaluate('fixture.unexpected')
            dashboard.close()
            page.close()
            alarms = worker.evaluate("chrome.alarms.getAll().then(list=>list.map(x=>x.name))")
            assert 'shardtune-poll' not in alarms, alarms
            print('PASS legacy data retained, dashboard opens at the original URL, no passive poll alarm, no unexpected network/CSP/popup console errors')
        finally:
            ctx.close()


if __name__ == '__main__':
    run()
