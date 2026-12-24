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
  const node = new Processor({ processorOptions: { settings } });
  return { node, events };
}

// 以 1 kHz 音為基準，在指定時間內提高音量。
function render(sr, rise, durationMs, startMs = 2000, settings = {}, baseDb = -28, envelope = () => 1) {
  const { node, events } = processor(sr, settings);
  const samples = ms => Math.round(ms * sr / 1000);
  const start = samples(startMs), end = start + samples(durationMs);
  const lag = settings.on === false ? 0 : samples(120);
  const n = Math.ceil((end + lag + samples(600)) / 128) * 128;
  const input = new Float32Array(n), output = new Float32Array(n);
  const base = Math.SQRT2 * 10 ** (baseDb / 20), loud = base * 10 ** (rise / 20);
  for (let i = 0; i < n; i++) {
    const amplitude = i >= start && i < end ? loud * envelope((i - start) / sr) : base;
    input[i] = amplitude * Math.sin(2 * Math.PI * 1000 * i / sr);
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

  test(sr + ' Hz 不設固定上限也擋得住第零秒爆音，後面原音不變', () => {
    for (const ms of [10, 1000]) {
      const { gain, events } = render(sr, 22, ms, 0);
      assert.ok(gain(0, 1) < -7);
      assert.ok(gain(ms - 5, ms) < -7);
      assert.equal(gain(ms + 300, ms + 500), 0);
      assert.equal(events.length, 1);
    }
  });

  test(sr + ' Hz 靜音片頭不耗掉開場保護', () => {
    const { gain } = render(sr, 114, 20, 7000, {}, -120);
    assert.ok(gain(0, 5) < -8);
  });

  test(sr + ' Hz 正常開場不變，關閉時大聲也直通', () => {
    const normal = render(sr, 0, 2000, 0, {}, -22);
    assert.equal(normal.gain(0, 2000), 0);
    assert.equal(normal.events.length, 0);
    const off = render(sr, 22, 100, 0, { on: false });
    assert.equal(off.gain(0, 100), 0);
    assert.equal(off.events.length, 0);
  });

  test(sr + ' Hz 音量穩定的片頭不先壓低再放大', () => {
    for (const db of [-16, -12, -9]) {
      const { gain, events, node } = render(sr, 0, 2400, 0, {}, db);
      assert.equal(gain(0, 2400), 0);
      assert.equal(events.length, 0);
      assert.ok(Number.isFinite(node.normDb));
    }
  });

  test(sr + ' Hz 第一個音節很輕，正常人聲接上來維持原音', () => {
    const syllables = t => t < 0.14 ? 0.07 : t % 0.25 < 0.18 ? 1 : 0.25;
    const { gain, events } = render(sr, 0, 1800, 0, {}, -14, syllables);
    assert.equal(gain(0, 1800), 0);
    assert.equal(events.length, 0);
  });

  test(sr + ' Hz 孤立的高峰不壓低開場，手動上限仍生效', () => {
    const accent = t => t < 0.001 ? 4 : 1;
    const { gain, events } = render(sr, 0, 600, 0, {}, -17, accent);
    assert.equal(gain(0, 600), 0);
    assert.equal(events.length, 0);
    const manual = render(sr, 0, 600, 0, { ceiling: -20 }, -14);
    assert.ok(manual.gain(0, 50) < -4);
  });

  test(sr + ' Hz 比開場保護更低的手動上限從第一聲生效', () => {
    const { gain } = render(sr, 22, 20, 0, { ceiling: -22 });
    assert.ok(gain(0, 10) < -14);
  });

  test(sr + ' Hz 前一秒已有短暫背景聲時，保護突然變大的第一下', () => {
    for (const start of [200, 475, 800, 950]) {
      const { gain } = render(sr, 18, 20, start);
      assert.ok(gain(0, 10) < -7, '爆音起點 ' + start + ' ms');
      assert.equal(gain(250, 350), 0);
    }
  });

  test(sr + ' Hz 間歇性短音能恢復，連續兩次長喇叭都要壓住', () => {
    // 每 230 ms 出現一個 45 ms 的短音，夾兩段 1.5 秒、比背景強 20 dB 的長音。
    const envelope = t => {
      if ((t >= 5 && t < 6.5) || (t >= 9 && t < 10.5)) return 10 ** (8 / 20);
      return t % 0.23 < 0.045 ? 1 : 0.04;
    };
    const { gain } = render(sr, 12, 12000, 3000, {}, -30, envelope);
    assert.equal(gain(3000, 4800), 0);
    assert.equal(gain(7500, 8500), 0);
    for (const start of [5000, 9000]) {
      assert.ok(gain(start, start + 10) < -5);
      assert.ok(gain(start + 1000, start + 1490) < -7);
    }
  });

  test(sr + ' Hz 小聲開場後保護第一下，接著恢復正常音量', () => {
    const { gain } = render(sr, 13, 5000, 4000, {}, -35);
    assert.ok(gain(0, 10) < -7);
    assert.ok(gain(1300, 1400) < -3);
    assert.equal(gain(2200, 4900), 0);
  });

  test(sr + ' Hz 新段落建立基準後仍遵守手動上限', () => {
    const { gain } = render(sr, 13, 4000, 3000, { ceiling: -25 }, -35);
    assert.ok(gain(3000, 3900) < -3);
  });

  test(sr + ' Hz 持續六秒的喇叭只記一次，結束後恢復', () => {
    const { gain, events } = render(sr, 18, 6000);
    assert.ok(gain(0, 10) < -12);
    assert.ok(gain(5900, 6000) < -13);
    assert.equal(gain(6250, 6300), 0);
    assert.equal(events.length, 1);
  });
}

test('整支音量偏大時只緩和開場，再平順恢復，手動選 50 則繼續限制', () => {
  const normal = render(48000, 0, 6000, 0, {}, -8);
  assert.ok(normal.gain(0, 10) < -7);
  assert.ok(normal.gain(1500, 1600) < -4);
  assert.ok(normal.gain(2000, 2100) > normal.gain(1500, 1600));
  assert.equal(normal.gain(4500, 6000), 0);
  assert.equal(normal.events.length, 1);
  const capped = render(48000, 0, 6000, 0, { ceiling: -10 }, -8);
  assert.ok(capped.gain(4500, 6000) < -2);
});

test('容許旁白短暫停頓，適應後遇到下一次爆音仍會保護', () => {
  const envelope = t => t >= 5 && t < 5.5 ? 4 : t % 0.5 < 0.35 ? 1 : 0.15;
  const { gain } = render(48000, 13, 6500, 4000, {}, -35, envelope);
  assert.equal(gain(4000, 4800), 0);
  assert.ok(gain(5000, 5010) < -5);
  assert.equal(gain(6000, 6300), 0);
});

test('持續強音超過舊版的 30 秒學習時間仍受保護', () => {
  const { gain } = render(48000, 18, 35000, 2000, {}, -28, t => 0.86 + 0.14 * Math.sin(12 * t));
  assert.ok(gain(0, 10) < -10);
  assert.ok(gain(34000, 35000) < -10);
});

test('安靜開場後的強弱節拍可以恢復，持續強音不放開', () => {
  const beat = t => 0.56 + 0.42 * Math.sin(4 * Math.PI * t);
  const music = render(48000, 25, 6500, 3000, {}, -35, beat);
  assert.ok(music.gain(0, 10) < -10);
  assert.equal(music.gain(5000, 6400), 0);
  const horn = render(48000, 25, 6500, 3000, {}, -35);
  assert.ok(horn.gain(5000, 6400) < -18);
});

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
  assert.equal(node.openSeconds, 0);
  x.fill(0);
  for (let i = 0; i < 80; i++) {
    node.process([[x]], [[y]]);
    assert.ok(y.every(v => v === 0));
  }
  assert.equal(node.normDb, null);
  assert.equal(node.startDb, null);
  assert.equal(node.duckDb, 0);
  assert.equal(events.length, 0);
  x.fill(0);
  for (let i = 0; i < x.length; i++) x[i] = 0.7 * Math.sin(i / 5);
  for (let i = 0; i < 60; i++) node.process([[x]], [[y]]);
  assert.ok(node.cur < -7);
  assert.equal(events.length, 1);
});
