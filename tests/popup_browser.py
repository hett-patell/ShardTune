"""Offline real-DOM regressions. Run: python tests/popup_browser.py (Playwright + Chromium)."""
import json
import os
import shutil
import time
import unittest
from pathlib import Path
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[1]
THEMES = {
    "default": "Default", "editorial-light": "Editorial Light", "editorial-dark": "Editorial Dark",
    "terminal": "Terminal", "signal-deck": "Signal Deck", "record-sleeve": "Record Sleeve",
    "night-drive": "Night Drive",
}
ART = """<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160">
<rect width="160" height="160" fill="#172b4a"/><circle cx="126" cy="35" r="22" fill="#f3ba85"/>
<path d="M0 106 59 48 106 104 160 77V160H0Z" fill="#516887"/>
<path d="M0 121 76 82 127 129 160 109V160H0Z" fill="#d08d78"/>
<path d="M0 144 63 112 112 149 160 124V160H0Z" fill="#233e4d"/>
</svg>"""
FIXTURE = """(() => {
  const c = window.chrome ||= {};
  const events = () => { const listeners = new Set(); return {
    addListener: f => listeners.add(f), fire: x => [...listeners].forEach(f => f(x)) }; };
  // Keep only the mock extension's settings across navigations in this isolated browser context.
  const values = JSON.parse(localStorage.getItem('shardtune-test-storage') || '{}');
  window.ports = []; window.sent = [];
  window.openedTabs = [];
  c.runtime = { getURL: path => 'chrome-extension://' + 'a'.repeat(32) + '/' + path, getManifest: () => ({version:'1.4.0'}), connect: ({name}) => {
    const p = { name, onMessage:events(), onDisconnect:events(), postMessage:m => window.sent.push(m),
      disconnect() { this.onDisconnect.fire(); } }; window.ports.push(p); return p;
  }};
  c.storage = {local: {
    get(keys,cb) {
      const x=Object.fromEntries([keys].flat().filter(k=>k in values).map(k=>[k,values[k]]));
      if (keys==='theme' && cb && sessionStorage.getItem('shardtune-test-delay-read')) window.finishThemeRead=()=>cb(x);
      else cb?.(x);
      return Promise.resolve(x);
    },
    set(v, cb) { Object.assign(values,v); localStorage.setItem('shardtune-test-storage', JSON.stringify(values)); cb?.(); return Promise.resolve(); }
  }};
  c.commands = {getAll(cb) { cb?.([]); return Promise.resolve([]); }};
  c.tabs = {async create({url}){ window.openedTabs.push(url); }};
  window.reply = msg => window.ports.at(-1).onMessage.fire(msg);
})();"""


def track(id_, title, artist="Glass Harbour"):
    return {"id": id_, "type": "track", "uri": "spotify:track:" + id_, "name": title,
            "artists": [{"name": artist}], "album": {"name": "Field Notes",
            "images": [{"url": "https://i.scdn.co/image/fixture"}]},
            "duration_ms": 217000, "external_urls": {"spotify": "https://open.spotify.com/track/" + id_}}


def playing(item):
    return {"type": "state", "data": {"item": item, "is_playing": True, "progress_ms": 72100,
            "repeat_state": "off", "shuffle_state": False, "actions": {"disallows": {}},
            "device": {"id":"desk", "name":"Studio speakers", "type":"Speaker", "supports_volume":True,
            "volume_percent": 56, "is_restricted":False, "is_active":True}}}


class Popup(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from playwright.sync_api import sync_playwright
        cls.pw = sync_playwright().start()
        exe = os.environ.get("CHROMIUM") or shutil.which("chromium") or shutil.which("google-chrome")
        cls.browser = cls.pw.chromium.launch(executable_path=exe, args=["--no-sandbox"])

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.pw.stop()

    def setUp(self):
        self.context = self.browser.new_context(viewport={"width": 400, "height": 600}, service_workers="block")
        self.addCleanup(self.context.close)
        self.context.add_init_script(FIXTURE)
        self.errors = []
        def local(route):
            url = urlsplit(route.request.url)
            if url.hostname == "i.scdn.co" and url.path == "/image/fixture":
                return route.fulfill(content_type="image/svg+xml", body=ART)
            if url.hostname != "fixture.invalid":
                return route.abort()
            f = ROOT / url.path.lstrip("/")
            if not f.is_file() or ROOT not in f.resolve().parents:
                return route.fulfill(status=404)
            mime = {".js":"application/javascript", ".css":"text/css", ".html":"text/html", ".svg":"image/svg+xml"}[f.suffix]
            headers = {"Content-Security-Policy": json.loads((ROOT/"manifest.json").read_text())["content_security_policy"]["extension_pages"]}
            route.fulfill(content_type=mime, body=f.read_bytes(), headers=headers)
        self.context.route("**/*", local)
        self.page = self.context.new_page()
        self.page.on("pageerror", lambda err: self.errors.append(str(err)))
        self.page.set_default_timeout(2000)
        self.page.goto("http://fixture.invalid/popup/popup.html")
        self.wait_until("window.ports.length > 0")

    def send(self, msg):
        self.page.evaluate("msg => window.reply(msg)", msg)

    def requests(self, action):
        return self.page.evaluate("a=>sent.filter(m=>m.action===a)", action)

    def wait_until(self, expression, *, arg=None):
        # Re-evaluate via the automation protocol. In-page polling would use eval()
        # after the first false result, which an MV3 popup correctly disallows.
        end = time.monotonic() + 2
        while not self.page.evaluate(expression, arg):
            if time.monotonic() >= end:
                self.fail("Timed out waiting for " + expression)
            time.sleep(0.02)

    def wait_for(self, action, count=1):
        self.wait_until("([a,n])=>sent.filter(m=>m.action===a).length >= n", arg=[action, count])
        return self.requests(action)[-1]

    def connect(self):
        self.send({"type":"client-id-status", "data":True})
        self.send({"type":"auth-success"})
        self.send(playing(track("a", "Long Way Home")))
        saved = self.requests("check-saved")
        if saved:
            self.send({"type":"saved-status", "data":{"trackId":"a","saved":False}})

    def test_new_authorization_invalidates_account_owned_content_even_on_same_track(self):
        self.connect()
        queue = self.requests("get-queue")[-1]
        self.send({"type":"queue","requestId":queue["requestId"],"data":{"queue":[track("priv","Private mix A")]}})
        self.page.locator("#search-btn").click()
        self.send({"type":"auth-success"})
        self.send({"type":"error","action":"get-state","status":403,"data":"Not permitted"})
        self.assertFalse(self.page.locator("#search-input").is_visible())
        self.assertNotIn("Long Way Home",self.page.locator("#track-name").text_content())
        self.assertNotIn("Private mix A",self.page.locator("#queue-list").text_content())
        self.send(playing(track("a","Long Way Home")))
        self.assertEqual(len(self.requests("get-queue")),2)
        self.assertEqual(len(self.requests("check-saved")),2)
        self.send({"type":"queue","requestId":queue["requestId"],"data":{"queue":[track("priv","Private mix A")]}})
        self.assertNotIn("Private mix A",self.page.locator("#queue-list").text_content())

    def test_unknown_saved_status_retries_read_only_before_allowing_change(self):
        self.send({"type":"auth-success"})
        self.send(playing(track("a","Long Way Home")))
        first = self.requests("check-saved")[-1]
        self.send({"type":"error","action":"check-saved","data":"Connection failed","requestId":first["requestId"]})
        self.assertTrue(self.page.locator("#like-btn").is_enabled())
        self.page.locator("#like-btn").click()
        self.assertEqual(self.requests("toggle-save"),[])
        retry = self.requests("check-saved")[-1]
        self.assertNotEqual(retry["requestId"],first["requestId"])
        self.assertTrue(retry["force"])
        self.send({"type":"saved-status","data":{"trackId":"a","saved":True},"requestId":retry["requestId"]})
        self.page.locator("#like-btn").click()
        self.assertTrue(self.requests("toggle-save")[-1]["saved"])

    def test_signed_out_can_correct_or_cancel_a_configured_client_id(self):
        self.send({"type":"client-id-status","data":True})
        self.send({"type":"auth-required"})
        change = self.page.get_by_role("button",name="Change Client ID",exact=True)
        self.assertEqual(change.count(),1)
        change.click()
        field = self.page.locator("#client-id-input")
        self.assertTrue(field.is_visible())
        self.assertTrue(field.evaluate("e=>document.activeElement===e"))
        self.page.locator("#cancel-client-id").click()
        self.assertTrue(self.page.locator("#auth-btn").is_visible())
        self.assertEqual(self.requests("set-client-id"),[])
        change.click()
        field.fill("0123456789abcdef0123456789abcdef")
        self.page.locator("#save-id-btn").click()
        self.assertEqual(self.requests("set-client-id")[-1]["clientId"],"0123456789abcdef0123456789abcdef")
        self.send({"type":"client-id-saved"})
        self.assertTrue(self.page.locator("#auth-btn").is_visible())
        self.assertTrue(change.is_visible())

    def test_opening_player_does_not_prefetch_every_surface_or_read_queue_twice(self):
        self.connect()
        self.send(playing(track("a", "Long Way Home")))
        self.assertEqual(len(self.requests("get-queue")), 1, "cold start and first track must share one queue read")
        self.assertEqual(len(self.requests("get-state")), 1)
        self.assertEqual(self.page.evaluate("ports[0].name"), "shardtune-popup")
        self.assertFalse(self.requests("get-devices") or self.requests("get-playlists") or self.requests("get-profile"))
        self.assertEqual(self.page.locator("#track-name").text_content(), "Long Way Home")
        self.assertEqual(self.page.locator("#spotify-link").get_attribute("href"), "https://open.spotify.com/track/a")
        self.assertEqual(self.page.locator("#album-art").evaluate("el=>getComputedStyle(el).objectFit"), "contain")
        self.assertEqual(self.errors, [])

    def test_search_ignores_obsolete_results_even_between_keystroke_and_debounce(self):
        self.connect()
        self.page.locator("#search-btn").click()
        box = self.page.locator("#search-input")
        self.assertTrue(box.evaluate("e=>document.activeElement===e"))
        box.fill("north")
        old = self.wait_for("search")
        box.fill("northern")
        self.send({"type":"search-results","seq":old["seq"], "data":{"tracks":{"items":[track("x","Obsolete result")]}}})
        self.assertNotIn("Obsolete", self.page.locator("#search-results").text_content())
        new = self.wait_for("search", 2)
        self.send({"type":"search-results","seq":new["seq"], "data":{"tracks":{"items":[track("n","Northern Light")]}}})
        self.assertIn("Northern Light", self.page.locator("#search-results").text_content())
        box.fill("")
        self.send({"type":"error","action":"search","seq":new["seq"],"data":"late failure"})
        self.assertNotIn("late failure", self.page.locator("#search-results").text_content())
        self.assertNotIn("Northern Light", self.page.locator("#search-results").text_content())
        box.press("Escape")
        self.assertTrue(self.page.locator("#search-btn").evaluate("e=>document.activeElement===e"))
        self.send({"type":"search-results","seq":new["seq"],"data":{"tracks":{"items":[track("x","Ghost")]}}})
        self.assertFalse(self.page.locator("#search-results").is_visible())

    def test_followed_playlist_reads_and_ignores_closed_and_obsolete_requests(self):
        self.connect()
        self.page.locator("#playlists-btn").click()
        listing = self.wait_for("get-playlists")
        items = [{"id":"pl","uri":"spotify:playlist:pl","name":"Followed mix","owner":{"id":"someone-else"}}]
        self.send({"type":"playlists","requestId":listing["requestId"],"data":{"items":items}})
        link = self.page.get_by_role("button", name="Browse Followed mix")
        link.click()
        old = self.wait_for("get-playlist-tracks")
        self.page.locator("#playlist-back").click()
        link.click()
        cur = self.wait_for("get-playlist-tracks",2)
        msg = {"type":"playlist-tracks","data":{"playlistId":"pl","contextUri":"spotify:playlist:pl","items":{"items":[{"item":track("s","Old item")}]}}}
        self.send({**msg, "requestId":old["requestId"]})
        self.assertNotIn("Old item", self.page.locator("#playlist-items").text_content())
        self.send({"type":"playlist-tracks","requestId":cur["requestId"],"status":404,
                   "data":{"playlistId":"pl","items":None,"error":"HTTP 404"}})
        self.assertIn("unavailable", self.page.locator("#playlist-items").text_content().lower())
        self.assertNotIn("empty", self.page.locator("#playlist-items").text_content().lower())
        self.assertTrue(self.page.locator("#playlist-play").is_enabled())
        for case, response, expected in [
                ("forbidden", {"status":403,"data":{"items":None,"error":"HTTP 403"}}, "access"),
                ("empty", {"data":{"items":{"items":[]}}}, "empty"),
                ("missing", {"data":{"items":{"items":[{"item":None}]}}}, "unavailable"),
                ("ok", {"data":{"items":{"items":[{"item":track("b","Blue Hour")}]}}}, "blue hour")]:
            with self.subTest(case=case):
                self.page.locator("#playlist-back").click()
                link.click()
                rid = self.requests("get-playlist-tracks")[-1]["requestId"]
                self.send({"type":"playlist-tracks","requestId":rid,
                           **response,"data":{**response["data"],"playlistId":"pl","contextUri":"spotify:playlist:pl"}})
                self.assertIn(expected,self.page.locator("#playlist-items").text_content().lower())
        self.page.get_by_role("button",name="Play Blue Hour",exact=True).click()
        self.assertEqual(self.requests("play")[-1]["contextUri"], "spotify:playlist:pl")
        self.assertEqual(self.requests("play")[-1]["offset"], {"uri":"spotify:track:b"})

    def test_episode_is_a_spotify_link_in_queue_and_plays_only_in_playlist_context(self):
        self.connect()
        episode = {"id":"e", "name":"Side B", "type":"episode", "uri":"spotify:episode:e",
                   "duration_ms":180000, "show":{"name":"Night Desk"}}
        req = self.wait_for("get-queue")
        self.send({"type":"queue","requestId":req["requestId"],"data":{"queue":[episode, track("t","Side A")]}})
        queue = self.page.locator("#queue-list")
        self.assertEqual(queue.get_by_role("link",name="Side B").get_attribute("href"), "https://open.spotify.com/episode/e")
        self.assertEqual(queue.get_by_role("button",name="Play Side B",exact=True).count(), 0)
        queue.get_by_role("button",name="Play Side A",exact=True).click()
        self.assertEqual(self.requests("play")[-1]["uris"], ["spotify:track:t"])
        self.page.locator("#playlists-btn").click()
        rid = self.wait_for("get-playlists")["requestId"]
        self.send({"type":"playlists","requestId":rid,"data":{"items":[{"id":"pl","uri":"spotify:playlist:pl","name":"Both sides"}]}})
        self.page.get_by_role("button",name="Browse Both sides").click()
        rid = self.wait_for("get-playlist-tracks")["requestId"]
        self.send({"type":"playlist-tracks","requestId":rid,"data":{"playlistId":"pl",
                   "contextUri":"spotify:playlist:pl","items":{"items":[{"item":episode}]}}})
        self.page.locator("#playlist-items").get_by_role("button",name="Play Side B",exact=True).click()
        command = self.requests("play")[-1]
        self.assertEqual(command.get("contextUri"), "spotify:playlist:pl")
        self.assertEqual(command.get("offset"), {"uri":"spotify:episode:e"})
        self.assertNotIn("uris", command)

    def test_empty_stale_and_restricted_playback_remain_distinct(self):
        self.connect()
        self.send({"type":"error", "action":"get-state", "status":429, "data":"Spotify rate limit"})
        self.assertTrue(self.page.locator("#play-btn").is_disabled())
        self.assertIn("last", self.page.locator("#playback-status").text_content().lower())
        self.assertIn("Long Way Home", self.page.locator("#track-name").text_content())
        self.assertIn("rate", self.page.locator("#state-message").text_content().lower())
        self.send({"type":"state","data":None})
        self.assertNotIn("Long Way Home", self.page.locator("#track-name").text_content())
        self.assertFalse(self.page.locator("#album-art").is_visible())
        self.page.locator("#device-trigger").click()
        self.assertEqual(len(self.requests("get-devices")), 1)
        m = self.requests("get-devices")[-1]
        self.send({"type":"devices","requestId":m["requestId"],"data":{"devices":[]}})
        self.assertIn("no devices",self.page.locator("#device-dropdown").text_content().lower())
        self.page.keyboard.press("Escape")
        state = playing(track("b", "Silver Lining"))
        state["data"]["device"]["supports_volume"] = False
        state["data"]["actions"]["disallows"] = {"skipping_next":True, "seeking":True}
        self.send(state)
        self.assertTrue(self.page.locator("#next-btn").is_disabled())
        self.assertTrue(self.page.locator("#progress-track").is_disabled())
        self.assertTrue(self.page.locator("#vol-track").is_disabled())

    def test_worker_reconnect_after_paused_polling_requires_a_real_retry_click(self):
        self.connect()
        self.send({"type":"error","action":"get-state","status":429,"quotaScope":"player","quotaFeature":"player",
                   "reason":"QUOTA_EXCEEDED","automaticPaused":True,"data":"Stopped"})
        self.page.evaluate("ports[0].onDisconnect.fire()")
        self.wait_until("ports.length === 2")
        self.assertEqual(len(self.requests("get-state")),1)
        self.assertIn("quota",self.page.locator("#state-message").text_content().lower())
        self.page.locator("#state-retry").click()
        self.assertEqual(len(self.requests("get-state")),2)
        self.assertTrue(self.requests("get-state")[-1]["force"])
        self.send({"type":"auth-success"})
        self.send(playing(track("b","Recovered track")))
        self.assertTrue(self.page.locator("#play-btn").is_enabled())

    def test_worker_reconnect_does_not_resume_exhausted_queue_automatically(self):
        self.connect()
        q = self.requests("get-queue")[-1]
        self.send({"type":"error","action":"get-queue","requestId":q["requestId"],"status":429,
                   "reason":"QUOTA_EXCEEDED","quotaScope":"other","quotaFeature":"queue","data":"Queue quota"})
        self.page.evaluate("ports[0].onDisconnect.fire()")
        self.wait_until("ports.length === 2")
        self.send({"type":"auth-success"})
        self.send(playing(track("b","Recovered track")))
        self.assertEqual(len(self.requests("get-queue")),1)
        self.assertTrue(self.page.locator("#play-btn").is_enabled())

    def test_queue_quota_holds_only_automatic_queue_reads_until_explicit_retry(self):
        self.connect()
        q = self.requests("get-queue")[-1]
        saved = self.requests("check-saved")[-1]
        error = {"type":"error","status":429,"reason":"QUOTA_EXCEEDED","quotaScope":"other","quotaFeature":"queue","data":"Quota exceeded"}
        self.send({**error,"action":"get-queue","requestId":q["requestId"]})
        self.send({**error,"action":"check-saved","requestId":saved["requestId"]})
        self.assertIn("now playing",self.page.locator("#playback-status").text_content().lower())
        self.assertTrue(self.page.locator("#play-btn").is_enabled())
        self.send(playing(track("b","Blue Hour")))
        self.assertEqual(len(self.requests("get-queue")),1)
        self.assertEqual(len(self.requests("check-saved")),2)
        self.assertIn("refresh",self.page.locator("#queue-list").text_content().lower())
        self.page.locator("#queue-refresh").click()
        retry=self.requests("get-queue")[-1]
        self.assertTrue(retry["force"])
        self.assertEqual(len(self.requests("get-queue")),2)
        self.send({"type":"queue","requestId":retry["requestId"],"data":{"queue":[]}})
        self.send(playing(track("c","Third track")))
        self.assertEqual(len(self.requests("get-queue")),3)

    def test_saved_quota_holds_only_automatic_library_checks(self):
        self.connect()
        r = self.requests("check-saved")[-1]
        self.send({"type":"error","action":"check-saved","requestId":r["requestId"],"status":429,
                   "reason":"QUOTA_EXCEEDED","quotaScope":"other","quotaFeature":"saved","data":"Quota exceeded"})
        self.send(playing(track("b","Blue Hour")))
        self.assertEqual(len(self.requests("get-queue")),2)
        self.assertEqual(len(self.requests("check-saved")),1)
        self.page.locator("#like-btn").click()
        self.assertEqual(len(self.requests("check-saved")),2)
        self.assertEqual(self.requests("check-saved")[-1]["trackId"],"b")
        self.assertEqual(self.requests("toggle-save"),[])

    def test_player_quota_marks_last_playback_and_offers_manual_recovery(self):
        self.connect()
        self.send({"type":"error","action":"get-state","status":429,"quotaScope":"player","quotaFeature":"player",
                   "reason":"QUOTA_EXCEEDED","automaticPaused":True,"data":"Cannot refresh"})
        self.assertIn("last", self.page.locator("#playback-status").text_content().lower())
        self.assertIn("quota", self.page.locator("#state-message").text_content().lower())
        self.page.locator("#state-retry").click()
        self.assertTrue(self.requests("get-state")[-1]["force"])

    def test_episode_has_bounded_15_second_seek_and_respects_playback_restrictions(self):
        self.connect()
        episode = {"name":"Night shifts","type":"episode","id":"e","uri":"spotify:episode:e",
                   "show":{"name":"Field Recordings"},"duration_ms":60000}
        msg = playing(episode)
        msg["data"]["is_playing"] = False
        msg["data"]["progress_ms"] = 4000
        self.send(msg)
        self.page.get_by_role("button",name="Back 15 seconds").click()
        self.assertEqual(self.requests("seek")[-1]["positionMs"],0)
        self.page.get_by_role("button",name="Forward 15 seconds").click()
        self.assertEqual(self.requests("seek")[-1]["positionMs"],19000)
        msg["data"]["actions"]["disallows"]={"seeking":True}
        self.send(msg)
        self.assertTrue(self.page.get_by_role("button",name="Forward 15 seconds").is_disabled())

    def test_queue_preserves_spotify_order_and_distinguishes_failure_from_empty(self):
        self.connect()
        req = self.requests("get-queue")[-1]
        item = track("dup", "Afterimages")
        self.send({"type":"queue","requestId":req["requestId"],"data":{"queue":[item,item]}})
        self.assertEqual(self.page.locator("#queue-list").get_by_role("link",name="Afterimages",exact=True).count(),2)
        self.send(playing(track("b","New track")))
        req2 = self.requests("get-queue")[-1]
        self.send({"type":"queue","requestId":req["requestId"],"data":{"queue":[]}})
        self.send({"type":"error","action":"get-queue","requestId":req2["requestId"],"status":403,"data":"Spotify denied access"})
        self.assertIn("access", self.page.locator("#queue-list").text_content().lower())
        self.assertNotIn("empty", self.page.locator("#queue-list").text_content().lower())

    def test_sleep_confirmation_and_seven_themes_survive_keyboard_navigation(self):
        self.connect()
        self.page.locator("#sleep-btn").focus()
        self.page.keyboard.press("Enter")
        self.page.get_by_role("button",name="15 minutes",exact=True).click()
        self.assertEqual(self.requests("set-sleep")[-1]["minutes"],15)
        self.assertNotIn("15", self.page.locator("#sleep-countdown").text_content())
        expires = self.page.evaluate("Date.now()+15*60000")
        self.send({"type":"sleep-set","data":{"expiresAt":expires}})
        self.assertIn("15",self.page.locator("#sleep-countdown").text_content())
        self.page.locator("#settings-btn").click()
        for theme, name in THEMES.items():
            button = self.page.get_by_role("button",name=name,exact=True)
            self.assertEqual(button.count(),1,name)
            button.press("Enter")
            self.assertTrue(button.evaluate("e=>document.activeElement===e"))
            self.assertEqual(self.page.locator("html").get_attribute("data-theme"), theme)
            self.assertEqual(button.get_attribute("aria-pressed"), "true")
            self.assertEqual(self.page.locator(".themes [aria-pressed=true]").count(), 1)
            self.assertEqual(self.page.evaluate("(async()=> (await chrome.storage.local.get('theme')).theme)()"), theme)
        self.page.locator("#settings-back").click()
        self.assertTrue(self.page.locator("#settings-btn").evaluate("e=>document.activeElement===e"))

    def test_new_popup_restores_appearance_and_defaults_on_unknown_or_missing_value(self):
        # Reopen the real document, with the same simulated browser storage area.
        self.assertEqual(self.page.locator("html").get_attribute("data-theme"), "default")
        for value in [*THEMES, "signal", None]:
            self.page.evaluate("theme => chrome.storage.local.set({theme})", value)
            self.page.reload()
            self.wait_until("window.ports.length > 0")
            expected = value if value in THEMES else "default"
            self.assertEqual(self.page.locator("html").get_attribute("data-theme"), expected)
            self.assertEqual(self.page.locator(".themes [aria-pressed=true]").get_attribute("data-theme-value"), expected)

        # A quick keyboard selection wins over an older, slow startup read.
        self.page.evaluate("""async () => {
            await chrome.storage.local.set({theme:'record-sleeve'});
            sessionStorage.setItem('shardtune-test-delay-read','1');
        }""")
        self.page.reload()
        self.wait_until("typeof window.finishThemeRead === 'function'")
        self.connect()
        self.page.locator("#settings-btn").click()
        self.page.get_by_role("button",name="Night Drive",exact=True).press("Enter")
        self.page.evaluate("window.finishThemeRead()")
        self.assertEqual(self.page.locator("html").get_attribute("data-theme"), "night-drive")
        self.assertEqual(self.page.locator(".themes [aria-pressed=true]").get_attribute("data-theme-value"), "night-drive")
        self.page.evaluate("sessionStorage.removeItem('shardtune-test-delay-read')")
        self.page.reload()
        self.wait_until("window.ports.length > 0")
        self.assertEqual(self.page.locator("html").get_attribute("data-theme"), "night-drive")

    def test_auth_heading_keeps_words_intact_at_narrow_browser_width(self):
        self.page.set_viewport_size({"width": 289, "height": 687})
        self.send({"type": "auth-required"})
        title = self.page.locator("#auth-title")
        self.assertTrue(self.page.evaluate("""() => {
            const title = document.querySelector("#auth-title");
            const lines = title.innerHTML.split("<br>").map(part => part.trim());
            return lines.length === 2 && title.scrollWidth <= title.clientWidth &&
                getComputedStyle(title).overflowWrap === "normal";
        }"""))

    def test_opens_the_packaged_dashboard_from_the_popup(self):
        self.send({"type": "auth-success"})
        self.send(playing(track("a", "Long Way Home")))
        self.page.get_by_role("button", name="Open dashboard", exact=True).click()
        self.assertEqual(self.page.evaluate("window.openedTabs"),
                         ["chrome-extension://" + "a" * 32 + "/dashboard/dashboard.html"])

    def test_dashboard_is_available_before_spotify_sign_in(self):
        self.send({"type": "auth-required"})
        self.page.get_by_role("button", name="Open dashboard", exact=True).click()
        self.assertEqual(self.page.evaluate("window.openedTabs"),
                         ["chrome-extension://" + "a" * 32 + "/dashboard/dashboard.html"])

    def test_every_theme_keeps_the_same_popup_width(self):
        self.page.set_viewport_size({"width": 400, "height": 600})
        self.connect()
        widths = {}
        for theme, name in THEMES.items():
            self.page.locator("#settings-btn").click()
            self.page.get_by_role("button", name=name, exact=True).press("Enter")
            self.page.keyboard.press("Escape")
            widths[theme] = self.page.evaluate("Math.round(document.documentElement.getBoundingClientRect().width)")
        self.assertEqual(set(widths.values()), {500}, widths)

    def test_home_preview_all_controls_fit_and_no_page_errors(self):
        self.connect()
        queue = [track("b","Signal Coast","Oriel"), track("c","The Blue Between","Fern & Field"), track("d","Still Frames","Lumen Park")]
        req = self.requests("get-queue")[-1]
        self.send({"type":"queue","requestId":req["requestId"],"data":{"queue":queue}})
        self.page.locator("#album-art").evaluate("el=>el.decode()")
        for width in (500, 640):
            self.page.set_viewport_size({"width":width, "height":570})
            for theme, name in THEMES.items():
                with self.subTest(theme=theme, width=width):
                    self.page.locator("#settings-btn").click()
                    self.page.get_by_role("button",name=name,exact=True).press("Enter")
                    self.assertTrue(self.page.evaluate("document.activeElement.matches(':focus-visible')"))
                    self.assertFalse(self.page.locator(".sheet-body").evaluate("e => e.scrollWidth > e.clientWidth"))
                    self.page.keyboard.press("Escape")
                    self.assertFalse(self.page.evaluate("document.documentElement.scrollWidth > innerWidth"))
                    self.assertFalse(self.page.locator(".page-scroll").evaluate("e => e.scrollWidth > e.clientWidth"))
                    for selector in ["#play-btn","#device-trigger","#queue-list","#spotify-link"]:
                        self.assertTrue(self.page.locator(selector).evaluate("e=>e.getBoundingClientRect().top < innerHeight"))
                    self.assertTrue(self.page.locator("#album-art").evaluate("""e => {
                        const s = getComputedStyle(e), r = e.getBoundingClientRect();
                        return e.complete && e.naturalWidth > 0 && e.naturalWidth === e.naturalHeight &&
                            Math.abs(r.width-r.height) <= 1 && s.objectFit === 'contain' && s.filter === 'none' &&
                            s.opacity === '1' && s.transform === 'none';
                    }"""))
                    self.assertEqual(self.page.locator("#spotify-link img:visible").count(), 1)
                    expected = "black" if theme == "editorial-light" else "white"  # Sleeve uses a dark footer.
                    self.assertTrue(self.page.locator("#spotify-link img:visible").get_attribute("src").endswith("-"+expected+".svg"))
                    cover = self.page.locator("#art-frame").bounding_box()
                    meta = self.page.locator(".meta").bounding_box()
                    self.assertEqual(cover["x"] > meta["x"], theme in {"signal-deck", "record-sleeve"})
                    if theme == "signal-deck":
                        self.assertEqual(self.page.locator(".transport").evaluate("e=>getComputedStyle(e).display"), "grid")
        if path := os.environ.get("SHARDTUNE_POPUP_PREVIEW"):
            self.page.locator("body").screenshot(path=path)
        self.assertEqual(self.errors, [])

    def test_unexplained_403_lists_checks_not_a_diagnosis_for_the_requested_action(self):
        self.connect()
        self.send({"type":"error","action":"pause","status":403,"data":"Forbidden"})
        text = self.page.locator("#feedback").text_content().lower()
        for clue in ["allowlist", "owner", "premium", "permission", "playback"]:
            self.assertIn(clue, text)
        self.assertNotIn("you are not", text)
        self.page.locator("#device-trigger").click()
        request = self.wait_for("get-devices")
        self.send({"type":"error","action":"get-devices","requestId":request["requestId"],"status":403,"data":"Forbidden"})
        text = self.page.locator("#device-dropdown").text_content().lower()
        for clue in ["allowlist", "owner", "premium", "permission"]:
            self.assertIn(clue, text)
        self.assertNotIn("playback account", text, "don't blame playback-user Premium for a non-control read")

    def test_specific_403_reasons_do_not_send_every_user_through_reauthorization(self):
        self.connect()
        for reason, clue, unrelated in [
            ("INSUFFICIENT_SCOPE", "reconnect", "premium"),
            ("PREMIUM_REQUIRED", "premium", "reconnect"),
            ("USER_NOT_REGISTERED", "user management", "premium"),
        ]:
            self.send({"type":"error","action":"pause","status":403,"reason":reason,"data":"Forbidden"})
            text = self.page.locator("#feedback").text_content().lower()
            self.assertIn(clue, text)
            self.assertNotIn(unrelated, text)

    def test_saved_check_403_is_explained_without_firing_a_toast_on_every_track(self):
        self.connect()
        request = self.requests("check-saved")[-1]
        self.send({"type":"error","action":"check-saved","requestId":request["requestId"],"status":403,
                   "reason":"INSUFFICIENT_SCOPE","data":"Forbidden"})
        like = self.page.locator("#like-btn")
        self.assertIn("retry", like.get_attribute("aria-label").lower())
        self.assertIn("reconnect", like.get_attribute("title").lower())
        self.assertFalse(self.page.locator("#feedback").is_visible())


if __name__ == "__main__":
    unittest.main()
