"""Runs the same nonvisual popup interaction contracts as popup_browser.py with jsdom instead of Chromium.

Test dependency only: npm install --prefix /tmp/shardtune-dom --no-save --ignore-scripts jsdom@26.1.0
NODE_PATH=/tmp/shardtune-dom/node_modules python tests/popup_dom.py -v
No remote resources load; only the Chrome port/storage and native dialog/keyboard defaults are modeled.
This cannot verify rendering, native keyboard interaction, CSP, real MV3 installation or account access.
"""
import json
import os
from pathlib import Path
import subprocess
import unittest

import popup_browser as checks


class Page:
    def __init__(self, process):
        self.process = process
        self.keyboard = self

    def rpc(self, operation, **fields):
        proc = self.process
        proc.stdin.write(json.dumps({'do':operation, **fields})+'\n')
        proc.stdin.flush()
        line = proc.stdout.readline()
        if not line:
            raise RuntimeError('jsdom adapter exited; install the optional test dependency (see module docstring).')
        reply = json.loads(line)
        if not reply['ok']:
            raise AssertionError(reply['error'])
        return reply.get('value')

    def evaluate(self, expression, arg=None):
        return self.rpc('evaluate', src=expression, arg=arg)

    def wait_for_function(self, expression, *, arg=None):
        return self.rpc('wait', src=expression, arg=arg)

    def press(self, key):
        return self.rpc('press', arg=key)

    def locator(self, css):
        return Element(self, [{'css':css}])

    def get_by_role(self, role, *, name, exact=False):
        return Element(self, [{'role':role,'name':name,'exact':exact}])


class Element:
    def __init__(self, page, steps):
        self.page, self.steps = page, steps

    def get_by_role(self, role, *, name, exact=False):
        return Element(self.page, [*self.steps, {'role':role,'name':name,'exact':exact}])

    def evaluate(self, expression):
        return self.page.rpc('evaluate', src=expression, steps=self.steps)

    def __getattr__(self, name):
        if name not in {'click','count','fill','focus','get_attribute','is_disabled','is_enabled','is_visible','press','text_content'}:
            raise AttributeError(name)
        return lambda arg=None: self.page.rpc(name, arg=arg, steps=self.steps)


class SimulatedPopup(checks.Popup):
    @classmethod
    def setUpClass(cls):
        cls.proc = subprocess.Popen(['node','--experimental-vm-modules',str(Path(__file__).with_name('popup_dom_bridge.cjs'))],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        cls.page = Page(cls.proc)

    @classmethod
    def tearDownClass(cls):
        cls.proc.stdin.close()
        cls.proc.wait(timeout=5)
        cls.proc.stdout.close()

    def setUp(self):
        self.errors = []
        self.page.rpc('boot', root=os.environ.get('SHARDTUNE_EXTENSION', str(checks.ROOT)), fixture=checks.FIXTURE)
        self.wait_until('window.ports.length > 0')

    def tearDown(self):
        errors = self.page.rpc('errors')
        self.page.rpc('dispose')
        self.assertEqual(errors, [])

    @unittest.skip('browser navigation required to reopen the popup against persistent storage')
    def test_new_popup_restores_appearance_and_defaults_on_unknown_or_missing_value(self):
        pass

    @unittest.skip('real browser required for image decoding, layout and screenshots')
    def test_home_preview_all_controls_fit_and_no_page_errors(self):
        pass


if __name__ == '__main__':
    unittest.main()
