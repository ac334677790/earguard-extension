// Wrap WebM appends in the player world. Keep the audio bytes in this closure.
(() => {
  'use strict';
  if (window.__earGuardPrefetch || location.origin === 'null') return;
  window.__earGuardPrefetch = true;
  const MS = window.MediaSource;
  if (!MS || !MS.prototype.addSourceBuffer) return;
  const MAX_BYTES = 4 * 1024 * 1024;
  const ahead = { id: 0, init: null, buf: new Uint8Array(0), scale: 1e6, queue: [], busy: false };
  let enabled = false, generation = 0;
  function resetAhead() {
    generation++;
    ahead.queue = [];
    ahead.buf = new Uint8Array(0);
    ahead.init = null;
    window.postMessage({ __earguard: 'reset' }, location.origin);
  }
  function startsWebM(b) {
    return b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
  }
  window.addEventListener('earguard:enable', () => { enabled = true; });
  window.addEventListener('earguard:disable', () => { enabled = false; resetAhead(); });
  window.dispatchEvent(new Event('earguard:ready'));

  function vint(a, i) {
    const f = a[i];
    if (f === undefined) return null;
    let len = 1, mask = 0x80;
    while (len <= 8 && !(f & mask)) { len++; mask >>= 1; }
    if (len > 8 || i + len > a.length) return null;
    let v = f & (mask - 1), ones = v === mask - 1;
    for (let j = 1; j < len; j++) { v = v * 256 + a[i + j]; if (a[i + j] !== 255) ones = false; }
    return { len, val: v, unknown: ones };
  }
  function findCluster(a, from) {
    for (let i = from; i + 3 < a.length; i++) {
      if (a[i] === 0x1f && a[i + 1] === 0x43 && a[i + 2] === 0xb6 && a[i + 3] === 0x75) return i;
    }
    return -1;
  }
  function concat(a, b) {
    const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o;
  }
  function readTimecodeScale(init) {
    // TimecodeScale (2A D7 B1)，沒有就是預設 1,000,000 ns（毫秒）
    for (let i = 0; i + 3 < init.length; i++) {
      if (init[i] === 0x2a && init[i + 1] === 0xd7 && init[i + 2] === 0xb1) {
        const s = vint(init, i + 3); if (!s || s.unknown || s.val < 1 || s.val > 8 || i + 3 + s.len + s.val > init.length) break;
        let v = 0; for (let j = 0; j < s.val; j++) v = v * 256 + init[i + 3 + s.len + j];
        return v || 1e6;
      }
    }
    return 1e6;
  }

  function feedAhead(id, bytes) {
    if (id !== ahead.id || startsWebM(bytes)) { // 新的影片（或廣告）→ 從頭來
      resetAhead();
      ahead.id = id;
    }
    if (startsWebM(bytes)) {
      const ci = findCluster(bytes, 0);
      if ((ci > 0 ? ci : bytes.length) > 256 * 1024) return;
      ahead.init = ci > 0 ? bytes.slice(0, ci) : bytes.slice(0);
      ahead.scale = readTimecodeScale(ahead.init);
      ahead.buf = ci > 0 ? bytes.slice(ci) : new Uint8Array(0);
    } else {
      if (!ahead.init || ahead.buf.length + bytes.length > MAX_BYTES) { ahead.buf = new Uint8Array(0); return; }
      ahead.buf = concat(ahead.buf, bytes);
    }
    // 切出完整的 Cluster
    for (;;) {
      const a = ahead.buf;
      const i = findCluster(a, 0);
      if (i < 0) { ahead.buf = a.length > 3 ? a.slice(a.length - 3) : a; break; }
      const s = vint(a, i + 4);
      if (!s) { ahead.buf = a.slice(i); break; }
      const h = i + 4 + s.len;
      let end;
      if (s.unknown) { const nx = findCluster(a, h); if (nx < 0) { ahead.buf = a.slice(i); break; } end = nx; }
      else end = h + s.val;
      if (end <= h || end > MAX_BYTES) { ahead.buf = new Uint8Array(0); break; }
      if (end > a.length) { ahead.buf = a.slice(i); break; }
      if (a[h] !== 0xe7) { ahead.buf = a.slice(i + 4); continue; } // 不是真的 Cluster（資料剛好長得像）
      const t = vint(a, h + 1);
      if (!t || t.unknown || t.val < 1 || t.val > 8 || h + 1 + t.len + t.val > end) {
        ahead.buf = a.slice(end); continue;
      }
      let tc = 0; for (let j = 0; j < t.val; j++) tc = tc * 256 + a[h + 1 + t.len + j];
      if (ahead.init && ahead.queue.length < 12) ahead.queue.push({ generation, start: tc * ahead.scale / 1e9, data: a.slice(i, end) });
      ahead.buf = a.slice(end);
    }
    pumpAhead();
  }

  let kCoef = null;
  async function pumpAhead() {
    if (ahead.busy || !ahead.queue.length) return;
    ahead.busy = true;
    try {
      while (ahead.queue.length) {
        const job = ahead.queue.shift();
        if (!enabled || job.generation !== generation) continue;
        let ab;
        try {
          const oc = new OfflineAudioContext(1, 1, 48000);
          ab = await oc.decodeAudioData(concat(ahead.init, job.data).buffer);
        } catch (e) { continue; }
        if (!enabled || job.generation !== generation) continue;
        if (ab.duration <= 60) measureAhead(ab, job.start);
      }
    } finally { ahead.busy = false; }
  }

  function kWeightingCoef(fs) {
    let K = Math.tan(Math.PI * 1681.974450955533 / fs);
    const Vh = Math.pow(10, 3.999843853973347 / 20), Vb = Math.pow(Vh, 0.4996667741545416);
    let Q = 0.7071752369554196, a0 = 1 + K / Q + K * K;
    const s1 = { b0: (Vh + Vb * K / Q + K * K) / a0, b1: 2 * (K * K - Vh) / a0, b2: (Vh - Vb * K / Q + K * K) / a0,
      a1: 2 * (K * K - 1) / a0, a2: (1 - K / Q + K * K) / a0 };
    K = Math.tan(Math.PI * 38.13547087602444 / fs); Q = 0.5003270373238773; a0 = 1 + K / Q + K * K;
    return [s1, { b0: 1, b1: -2, b2: 1, a1: 2 * (K * K - 1) / a0, a2: (1 - K / Q + K * K) / a0 }];
  }

  function measureAhead(ab, start) {
    // 和 worklet 一樣用 K 加權，每 0.1 秒一格
    const sr = ab.sampleRate;
    if (!kCoef || kCoef.sr !== sr) kCoef = { sr, f: kWeightingCoef(sr) };
    const [s1, s2] = kCoef.f;
    const n = ab.length, nc = Math.min(2, ab.numberOfChannels);
    const bin = Math.round(sr * 0.1);
    const pw = new Float64Array(Math.ceil(n / bin));
    for (let c = 0; c < nc; c++) {
      const x = ab.getChannelData(c);
      let a1 = 0, a2 = 0, b1 = 0, b2 = 0;
      for (let i = 0; i < n; i++) {
        let v = x[i];
        let y = s1.b0 * v + a1; a1 = s1.b1 * v - s1.a1 * y + a2; a2 = s1.b2 * v - s1.a2 * y; v = y;
        y = s2.b0 * v + b1; b1 = s2.b1 * v - s2.a1 * y + b2; b2 = s2.b2 * v - s2.a2 * y;
        pw[(i / bin) | 0] += y * y;
      }
    }
    const levels = Array.from(pw, (power, j) => {
      const samples = Math.min(bin, n - j * bin) * nc;
      return 10 * Math.log10(power / samples + 1e-12);
    });
    // Only coarse loudness bins cross into the isolated world.
    window.postMessage({ __earguard: 'levels', start: Math.round(start * 10), levels }, location.origin);
  }

  let nextId = 1;
  const origAdd = MS.prototype.addSourceBuffer;
  MS.prototype.addSourceBuffer = function (mime) {
    const sb = origAdd.apply(this, arguments);
    try {
      if (/^audio\/webm/i.test(String(mime))) {
        const id = nextId++;
        const origAppend = sb.appendBuffer;
        sb.appendBuffer = function (data) {
          if (!enabled || !data || data.byteLength > MAX_BYTES) return origAppend.apply(this, arguments);
          try {
            const copy = data instanceof ArrayBuffer
              ? data.slice(0)
              : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
            feedAhead(id, new Uint8Array(copy));
          } catch (e) { /* 複製失敗就算了，不影響播放 */ }
          return origAppend.apply(this, arguments);
        };
      }
    } catch (e) { /* ignore */ }
    return sb;
  };
})();
