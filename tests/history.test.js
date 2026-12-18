'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const read = file => readFileSync(join(__dirname, '..', 'extension', file), 'utf8');

function history() {
  let listener;
  const data = {};
  const runtime = {
    id: 'test', getURL: path => 'chrome-extension://test/' + path,
    onMessage: { addListener(fn) { listener = fn; } },
  };
  const local = {
    get: async defaults => ({ ...defaults, ...data }),
    set: async patch => { Object.assign(data, patch); },
  };
  vm.runInNewContext(read('history.js'), { URL, chrome: { runtime, storage: { local } } });
  const send = (msg, source = {}) => new Promise(resolve =>
    listener(msg, { id: 'test', url: runtime.getURL('popup.html'), ...source }, resolve));
  const spike = (url, incognito = false) => send(
    { type: 'eg-spike', vt: 10, rise: 7, cut: 4 }, { url, tab: { incognito } });
  return { data, send, spike };
}

test('history needs local consent and rejects incognito events', async () => {
  const { data, send, spike } = history();
  const url = 'https://example.org/movie';
  await send({ type: 'eg-history', on: true }, { url, tab: {} });
  await spike(url);
  assert.equal(data.events, undefined);
  await send({ type: 'eg-history', on: true });
  await spike(url, true);
  assert.equal(data.events, undefined);
});

test('retain only a validated YouTube id, never a full URL or arbitrary parameters', async () => {
  const { data, send, spike } = history();
  await send({ type: 'eg-history', on: true });
  await spike('https://www.youtube.com/watch?v=abcdefghijk&private=hidden#fragment');
  await spike('https://youtube.com.example.org/watch?v=abcdefghijk');
  await spike('https://youtube.com/watch?v=too-short');
  assert.equal(data.events[2].video, 'abcdefghijk');
  assert.equal(data.events[1].video, undefined);
  assert.equal(data.events[0].video, undefined);
  assert.doesNotMatch(JSON.stringify(data.events), /hidden|fragment|watch|https:/);
});

test('serialize tabs, cap history, clear old and new formats on opt-out', async () => {
  const { data, send, spike } = history();
  await send({ type: 'eg-history', on: true });
  await Promise.all(Array.from({ length: 205 }, (_, i) => spike('https://site' + i + '.example.org')));
  assert.equal(data.events.length, 200);
  assert.equal(data.events[0].host, 'site204.example.org');
  assert.equal(data.events[199].host, 'site5.example.org');
  data.log = [{ title: 'legacy' }];
  await Promise.all([spike('https://example.org'), send({ type: 'eg-history', on: false }), spike('https://example.org')]);
  assert.equal(data.events.length + data.log.length, 0);
});

test('locale catalogs cover markup, popup and in-page messages', () => {
  const en = JSON.parse(read('_locales/en/messages.json'));
  const zh = JSON.parse(read('_locales/zh_TW/messages.json'));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  const src = read('popup.html') + read('popup.js') + read('content.js');
  for (const [, key] of src.matchAll(/(?:data-text="|\bt\('|i18n\.getMessage\(')(\w+)/g)) {
    assert.ok(en[key]?.message && zh[key]?.message, key);
  }
});
