"""Offline real-DOM regressions. Run: python tests/popup_browser.py (Playwright + Chromium)."""
import json
import os
import shutil
import time
import unittest
from pathlib import Path
from urllib.parse import urlsplit


ROOT = Path(os.environ.get("SHARDTUNE_FIXTURE_ROOT", Path(__file__).resolve().parents[1])).resolve()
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
  c.storage = {onChanged:events(), local: {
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
        self.context = self.browser.new_context(viewport={"width": 500, "height": 600}, service_workers="block")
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
                self.fail("Timed out waiting for " + expression + repr(self.errors))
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
