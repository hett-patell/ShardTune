import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const html = readFileSync(new URL('../popup/popup.html', import.meta.url), 'utf8');
const popup = new URL('../popup/popup.html', import.meta.url);
const sheets = [...html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="([^"]+)"/gi)].map(match => new URL(match[1], popup));

test('popup has no inline script, event attributes or remote font dependencies', () => {
  for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    assert.ok(/\bsrc=["'][^"']+["']/.test(script[1]) && !script[2].trim(), 'MV3 blocks inline scripts');
  }
  assert.doesNotMatch(html, /\son[a-z]+=\s*["']/i);
  assert.ok(sheets.length);
  for (const sheet of sheets) {
    assert.ok(sheet.href.startsWith(new URL('./', popup).href), 'only packaged popup stylesheets');
    assert.doesNotMatch(readFileSync(sheet, 'utf8'), /@import\b|url\(\s*["']?https?:/i);
  }
});

test('transport, device and search are native controls and precede the queue', () => {
  for (const id of ['play-btn','device-trigger','search-btn']) {
    const control = html.match(new RegExp('<button\\b[^>]*\\bid="'+id+'"[^>]*>'));
    assert.ok(control, id + ' needs keyboard button semantics');
    assert.ok(control.index < html.indexOf('id="queue-list"'));
  }
  for (const id of ['progress-track','vol-track']) {
    assert.ok(html.match(new RegExp('<input\\b(?=[^>]*\\bid="'+id+'")(?=[^>]*\\btype="range")[^>]*>')), id + ' needs native slider semantics');
  }
});

test('metadata can link to its source with locally bundled Spotify marks', () => {
  for (const color of ['black','white']) {
    const logoPath = '../icons/spotify-logo-' + color + '.svg';
    assert.ok(html.includes(logoPath), 'a legible official logo for ' + color + ' background variant');
    assert.ok(readFileSync(new URL(logoPath,new URL('../popup/popup.html', import.meta.url)), 'utf8').includes('<svg'));
  }
});

test('Appearance offers the seven named themes as accessible toggle buttons', () => {
  const buttons = [...html.matchAll(/<button\b([^>]*\bdata-theme-value="([^"]+)"[^>]*)>([\s\S]*?)<\/button>/g)];
  const choices = buttons.map(([, attributes, key, body]) => {
    assert.match(attributes, /\baria-pressed="(?:true|false)"/, key);
    return [key, body.replace(/<[^>]*>/g, '').trim()];
  });
  assert.deepEqual(choices, [
    ['default', 'Default'], ['editorial-light', 'Editorial Light'], ['editorial-dark', 'Editorial Dark'],
    ['terminal', 'Terminal'], ['signal-deck', 'Signal Deck'], ['record-sleeve', 'Record Sleeve'], ['night-drive', 'Night Drive'],
  ]);
});

test('the popup exposes a named dashboard launch control in its player header', () => {
  assert.ok(/<button id="dashboard-btn"[^>]*aria-label="Open dashboard"/.test(html));
});
