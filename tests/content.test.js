'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const source = readFileSync(join(__dirname, '../extension/content.js'), 'utf8');

// 以媒體事件驅動實際 content script，記錄模組載入、音源接線和 Worklet 訊息。
function player(enabled = true) {
  const handlers = {};
  const calls = [];
  class Media {
    currentSrc = 'blob:movie';
    currentTime = 0;
    paused = true;
  }
  const video = new Media();
  const events = { isSecureContext: true, dispatchEvent() {}, addEventListener(type, handler) { handlers[type] = handler; } };
  class Context {
    state = 'suspended';
    audioWorklet = { async addModule(file) { calls.push(file); } };
    async resume() { this.state = 'running'; calls.push('resume'); }
    createMediaElementSource(el) {
      assert.equal(el, video);
      calls.push('source');
      return { connect() {} };
    }
  }
  class Worklet {
    port = { postMessage(msg) { calls.push(msg.type); } };
    connect() {}
  }
  vm.runInNewContext(source, {
    Event, window: { ...events, AudioWorkletNode: Worklet }, document: { ...events, querySelectorAll: () => [] },
    location: { hostname: 'localhost' }, setInterval() {},
    HTMLMediaElement: Media, AudioContext: Context, AudioWorkletNode: Worklet,
    chrome: {
      i18n: { getMessage: key => key },
      runtime: { getURL: file => file, onMessage: { addListener() {} } },
      storage: {
        local: { get: (defaults, cb) => cb(defaults) },
        sync: { get: (defaults, cb) => cb({ ...defaults, enabled }) },
        onChanged: { addListener() {} },
      },
    },
  });
  return { video, calls, emit: type => handlers[type]({ type, target: video }) };
}

test('預載處理器，首次互動後播放只接線一次，回到片頭和換片都重設', async () => {
  const { video, calls, emit } = player();
  emit('loadstart');
  emit('loadedmetadata');
  assert.deepEqual(calls, ['worklet.js']);
  emit('pointerdown');
  video.paused = false;
  emit('play');
  emit('playing');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['worklet.js', 'resume', 'source', 'settings']);
  video.currentTime = 10;
  emit('seeking');
  assert.ok(!calls.includes('reset'));
  video.currentTime = 0;
  emit('seeking');
  emit('emptied');
  assert.deepEqual(calls.slice(4), ['reset', 'reset']);
});

test('關閉保護或跨域未開放音訊時，不預載也不接管音源', async () => {
  for (const enabled of [false, true]) {
    const { video, calls, emit } = player(enabled);
    if (enabled) video.currentSrc = 'https://example.com/movie.mp4';
    emit('loadstart');
    emit('loadedmetadata');
    emit('keydown');
    video.paused = false;
    emit('play');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, []);
  }
});
