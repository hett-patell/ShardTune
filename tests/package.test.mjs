import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'));

test('installing the extension cannot inject code into the Spotify web player', () => {
  assert.deepEqual(manifest.content_scripts ?? [], []);
  assert.deepEqual(manifest.user_scripts ?? [], []);
  for (const resource of [
    'content/token-grabber.js', 'content/token-bridge.js', 'utils/buddylist.js',
  ]) {
    assert.equal(existsSync(new URL(resource, root)), false, `still packaged: ${resource}`);
  }
});

test('only the controller storage, alarm and loopback authorization capabilities are granted', () => {
  // Opening a new tab and observing its closure do not need the broad "tabs" grant.
  assert.deepEqual([...(manifest.permissions ?? []), ...(manifest.optional_permissions ?? [])].sort(),
    ['alarms', 'storage', 'webNavigation']);
});

test('network access is limited to Spotify OAuth/API and the manual release check', () => {
  assert.deepEqual([...(manifest.host_permissions ?? []), ...(manifest.optional_host_permissions ?? [])].sort(),
    ['https://accounts.spotify.com/*', 'https://api.github.com/*', 'https://api.spotify.com/*']);
});

test('the bookmarked dashboard is packaged without reintroducing retired analytics', () => {
  for (const resource of ['dashboard/dashboard.html', 'dashboard/dashboard.js', 'dashboard/dashboard.css']) {
    assert.ok(existsSync(new URL(resource, root)), `missing dashboard resource: ${resource}`);
  }
  for (const resource of ['utils/analytics.js', 'utils/notifications.js']) {
    assert.equal(existsSync(new URL(resource, root)), false, `still packaged: ${resource}`);
  }
});

test('browsers without the request-cancellation APIs cannot install this build', () => {
  // AbortSignal.any(), required to combine a view cancellation with a deadline, shipped in Chromium 116.
  assert.ok(Number(manifest.minimum_chrome_version?.split('.')[0] ?? 0) >= 116);
});
