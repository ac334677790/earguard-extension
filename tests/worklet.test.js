'use strict';

// node --test tests/worklet.test.js
// 用實際的 AudioWorklet 處理器跑合成音，沒有聲音輸出，也不需第三方套件。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const source = readFileSync(join(__dirname, '../extension/worklet.js'), 'utf8');

function processor(sampleRate, settings) {
  let Processor;
  const events = [];
  vm.runInNewContext(source, {
    sampleRate,
    AudioWorkletProcessor: class {
      port = { postMessage(e) { if (e.type === 'spike') events.push(e); } };
    },
    registerProcessor(name, ctor) {
      assert.equal(name, 'earguard');
      Processor = ctor;
    },
  });
  const node = new Processor({ processorOptions: { settings: { ceiling: -10, ...settings } } });
  return { node, events };
}

// 以 -28 dB RMS 的 1 kHz 音為基準，在指定時間內提高音量。
function render(sr, rise, durationMs, startMs = 2000, settings = {}) {
  const { node, events } = processor(sr, settings);
  const samples = ms => Math.round(ms * sr / 1000);
  const start = samples(startMs), end = start + samples(durationMs);
  const lag = settings.on === false ? 0 : samples(120);
  const n = Math.ceil((end + lag + samples(600)) / 128) * 128;
  const input = new Float32Array(n), output = new Float32Array(n);
  const base = Math.SQRT2 * 10 ** (-28 / 20), loud = base * 10 ** (rise / 20);
  for (let i = 0; i < n; i++) {
    input[i] = (i >= start && i < end ? loud : base) * Math.sin(2 * Math.PI * 1000 * i / sr);
  }
  for (let i = 0; i < n; i += 128) {
    const x = input.subarray(i, i + 128), y = output.subarray(i, i + 128);
    node.process([[x]], [[y]]);
  }
  // 以爆音起點為時間零，對齊實際延遲後比較同一段聲音的能量。
  function gain(fromMs, toMs) {
    let a = 0, b = 0;
    for (let i = start + samples(fromMs); i < start + samples(toMs); i++) {
      a += input[i] ** 2;
      b += output[i + lag] ** 2;
    }
    return 10 * Math.log10(b / a);
  }
  return { gain, node, events };
}

for (const sr of [44100, 48000]) {
  test(sr + ' Hz 一般音量起伏不變', () => {
    const { gain, events } = render(sr, 3, 500);
    assert.equal(gain(-1000, 1000), 0);
    assert.equal(events.length, 0);
  });

  test(sr + ' Hz 短音的第一下與前後音量', () => {
    const mild = render(sr, 10, 10);
    assert.ok(mild.gain(0, 10) < -2);
    const { gain } = render(sr, 18, 10);
    assert.ok(gain(0, 2) < -10);
    assert.equal(gain(-150, -50), 0);
    assert.equal(gain(260, 310), 0);
  });

  test(sr + ' Hz 影片開頭還沒有基準時仍受上限保護', () => {
    const { gain } = render(sr, 22, 20, 0);
    assert.ok(gain(0, 10) < -3);
  });

  test(sr + ' Hz 持續六秒的喇叭只記一次，結束後恢復', () => {
    const { gain, events } = render(sr, 18, 6000);
    assert.ok(gain(0, 10) < -12);
    assert.ok(gain(5900, 6000) < -13);
    assert.equal(gain(6250, 6300), 0);
    assert.equal(events.length, 1);
  });
}

test('總開關關閉時原音直通且不記錄', () => {
  const { gain, events } = render(48000, 18, 500, 2000, { on: false });
  assert.equal(gain(-200, 800), 0);
  assert.equal(events.length, 0);
});

test('換片後清掉音量基準、等待播放的聲音及未回報的攔截', () => {
  const { node, events } = render(48000, 0, 100);
  assert.ok(Number.isFinite(node.normDb));
  const x = new Float32Array(128), y = new Float32Array(128);
  for (let i = 0; i < x.length; i++) x[i] = 0.7 * Math.sin(i / 5);
  for (let i = 0; i < 15; i++) node.process([[x]], [[y]]);
  assert.ok(node.duckDb < -3);
  node.port.onmessage({ data: { type: 'reset' } });
  x.fill(0);
  for (let i = 0; i < 80; i++) {
    node.process([[x]], [[y]]);
    assert.ok(y.every(v => v === 0));
  }
  assert.equal(node.normDb, null);
  assert.equal(node.duckDb, 0);
  assert.equal(events.length, 0);
});
