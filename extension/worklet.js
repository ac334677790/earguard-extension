// EarGuard — AudioWorklet 處理器（在音訊執行緒裡逐取樣點處理，不受網頁忙碌影響）
//
// 每個 128 取樣的區塊：
//   1) 量測「剛進來、還沒播出」的聲音（K 加權，接近人耳感受的響度）
//   2) 算出這一段該用多少增益：自動平均 + 壓縮 + 爆音壓低 + 峰值限制
//   3) 增益存進環狀表；播出時取「前瞻範圍內最小的增益」，所以爆音播出前音量就已經降下來
//   4) 原始聲音延遲 lookahead 後乘上增益輸出
//
// 不使用瀏覽器內建的 DynamicsCompressor（它會自動補償放大音量）。

const DB = (p) => 10 * Math.log10(p > 1e-12 ? p : 1e-12); // 功率 → dB
const AMP_DB = (a) => 20 * Math.log10(a > 1e-9 ? a : 1e-9);
const DB2LIN = (d) => Math.exp(d * 0.1151292546497023);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const BLOCK = 128;
const PEAK_CEIL = -1; // 最終輸出峰值上限 dBFS（避免破音）

function kWeighting(fs) {
  // ITU-R BS.1770 K 加權（libebur128 通用取樣率公式）
  let K = Math.tan(Math.PI * 1681.974450955533 / fs);
  const Vh = Math.pow(10, 3.999843853973347 / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  let Q = 0.7071752369554196;
  let a0 = 1 + K / Q + K * K;
  const s1 = {
    b0: (Vh + Vb * K / Q + K * K) / a0, b1: 2 * (K * K - Vh) / a0, b2: (Vh - Vb * K / Q + K * K) / a0,
    a1: 2 * (K * K - 1) / a0, a2: (1 - K / Q + K * K) / a0,
  };
  K = Math.tan(Math.PI * 38.13547087602444 / fs);
  Q = 0.5003270373238773;
  a0 = 1 + K / Q + K * K;
  const s2 = { b0: 1, b1: -2, b2: 1, a1: 2 * (K * K - 1) / a0, a2: (1 - K / Q + K * K) / a0 };
  return [s1, s2];
}

class EarGuardProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const sr = sampleRate;
    this.sr = sr;
    this.size = Math.ceil(sr * 1.05) + BLOCK * 2;           // 延遲緩衝：最多 1 秒
    this.buf = [new Float32Array(this.size), new Float32Array(this.size)];
    this.w = 0;
    this.ring = new Float32Array(Math.ceil(this.size / BLOCK) + 4); // 每區塊的目標增益 dB
    this.ringLen = this.ring.length;
    this.ri = 0;
    this.blockSec = BLOCK / sr;

    this.S = {
      on: true, autoLevel: false, target: -20, maxBoost: 6,
      protect: true, ceiling: -4, allow: 4, mode: 'duck', lookahead: 120,
    };
    this.L = Math.round(0.12 * sr); this.Lold = this.L; this.lx = 1; // 前瞻（取樣數）與切換用交叉淡化
    this.mix = 1;           // 1 = 處理後，0 = 直通（停用）

    // K 加權濾波器狀態 [聲道][級][z1,z2]
    this.kf = kWeighting(sr);
    this.kz = [[new Float64Array(2), new Float64Array(2)], [new Float64Array(2), new Float64Array(2)]];

    const a = (tau) => 1 - Math.exp(-this.blockSec / tau);
    this.aBurst = a(0.005); this.aFast = a(0.025); this.aMom = a(0.1); this.aShort = a(0.4); this.aMeter = a(0.08);
    this.burstP = 1e-6; this.fP = 1e-6; this.mP = 1e-6; this.sP = 1e-6;
    // 這支影片「平常」的音量 = 過去 30 秒裡第 90 百分位的響度（一般內容裡比較大聲的那種程度）。
    // 用百分位而不是平均：安靜的空檔不會把「平常」拉低，一般說話、音樂就不會被當成突然大聲。
    this.hist = new Float32Array(300); this.histN = 0; this.histI = 0; // 每 0.1 秒一筆，共 30 秒
    this.burstHist = new Float32Array(300);
    this.binMax = -120; this.normBurst = null;
    this.normDb = null; this.tick = 0; this.slow = 0; this.sinceNorm = 0;
    this.inLoud = false; this.loudQuiet = 0; // 是否在一段「比平常大」的聲音裡
    this.inMeterP = 1e-9; this.outMeterP = 1e-9;

    this.autoDb = 0; this.compDb = 0; this.duckDb = 0;
    this.cur = 0;           // 目前實際套用的增益 dB
    this.t = 0;             // 經過秒數
    this.inSpike = false; this.quietSince = 0; this.ev = null;
    this.lastStats = 0;

    this.port.onmessage = (e) => {
      const d = e.data;
      if (d && d.type === 'settings') this.apply(d.s);
      if (d && d.type === 'reset') this.resetMedia();
    };
    const init = options && options.processorOptions && options.processorOptions.settings;
    if (init) {
      this.apply(init);
      this.Lold = this.L; this.lx = 1;
      this.mix = this.S.on ? 1 : 0;
      this.normDb = null;
    }
  }

  resetMedia() {
    for (const b of this.buf) b.fill(0);
    for (const channel of this.kz) for (const z of channel) z.fill(0);
    this.ring.fill(0);
    this.burstP = this.fP = this.mP = this.sP = 1e-6;
    this.histN = this.histI = this.tick = this.slow = this.sinceNorm = 0;
    this.binMax = -120; this.normBurst = null;
    this.normDb = null;
    this.inLoud = this.inSpike = false;
    this.loudQuiet = this.quietSince = this.cur = this.duckDb = 0;
    this.ev = null;
  }

  apply(s) {
    Object.assign(this.S, s);
    const L = Math.round(clamp(this.S.lookahead, 20, 1000) / 1000 * this.sr);
    if (L !== this.L) { this.Lold = this.L; this.L = L; this.lx = 0; } // 平滑切換，不會爆一聲
    if (!this.S.autoLevel) { this.autoDb = 0; this.compDb = 0; }
    if (!this.S.protect) this.duckDb = 0;
  }

  kPower(x, ch) {
    // 回傳此區塊 K 加權後的平均功率
    const [s1, s2] = this.kf;
    const z1 = this.kz[ch][0], z2 = this.kz[ch][1];
    let sum = 0;
    for (let i = 0; i < x.length; i++) {
      let v = x[i];
      let y = s1.b0 * v + z1[0];
      z1[0] = s1.b1 * v - s1.a1 * y + z1[1];
      z1[1] = s1.b2 * v - s1.a2 * y;
      v = y;
      y = s2.b0 * v + z2[0];
      z2[0] = s2.b1 * v - s2.a1 * y + z2[1];
      z2[1] = s2.b2 * v - s2.a2 * y;
      sum += y * y;
    }
    return sum / x.length;
  }

  analyze(chans, n) {
    const S = this.S;
    // ---- 量測 ----
    let kp = 0, raw = 0, peak = 0;
    for (let c = 0; c < chans.length; c++) {
      const x = chans[c];
      kp += this.kPower(x, c);
      for (let i = 0; i < n; i++) {
        const v = x[i]; raw += v * v;
        const av = v < 0 ? -v : v; if (av > peak) peak = av;
      }
    }
    const nc = chans.length || 1;
    kp /= nc; raw /= nc * n;
    if (kp !== kp) { this.kz = [[new Float64Array(2), new Float64Array(2)], [new Float64Array(2), new Float64Array(2)]]; kp = 0; }
    this.burstP += this.aBurst * (kp - this.burstP);
    this.fP += this.aFast * (kp - this.fP);
    this.mP += this.aMom * (kp - this.mP);
    this.sP += this.aShort * (kp - this.sP);
    this.inMeterP += this.aMeter * (raw - this.inMeterP);
    const burstDb = DB(this.burstP), fDb = DB(this.fP), mDb = DB(this.mP), sDb = DB(this.sP);
    // 開頭資料少時，幾筆喇叭聲就足以拉高第 90 百分位。先保留原基準，再慢慢適應長時間的變化。
    this.binMax = Math.max(this.binMax, burstDb);
    if ((this.tick += this.blockSec) >= 0.1) {
      this.tick -= 0.1;
      const loud = this.inLoud || (this.normDb !== null && mDb > -40 && mDb > this.normDb + S.allow);
      if (!loud) this.slow = 0;
      else this.slow++;
      const learnLoud = this.slow > this.hist.length - this.histN && this.slow % 10 === 0;
      // 排除停頓時仍在衰減的響度，避免把說話音量估得太低。
      if (mDb > -45 && fDb > mDb - 3 && (!loud || learnLoud)) {
        this.burstHist[this.histI] = this.binMax;
        this.hist[this.histI] = mDb; this.histI = (this.histI + 1) % 300;
        if (this.histN < 300) this.histN++;
      }
      this.binMax = -120;
      if (this.histN >= 10 && (this.normDb === null || ++this.sinceNorm >= 5)) {
        this.sinceNorm = 0;
        const a = (this.sorted || (this.sorted = new Float32Array(300))).subarray(0, this.histN);
        a.set(this.hist.subarray(0, this.histN));
        a.sort(); // Float32Array 依數值排序，不產生新陣列（音訊執行緒裡少做記憶體配置）
        this.normDb = a[Math.floor((this.histN - 1) * 0.9)];
        a.set(this.burstHist.subarray(0, this.histN));
        a.sort();
        this.normBurst = a[Math.floor((this.histN - 1) * 0.95)];
      }
    }
    const longDb = this.normDb === null ? 99 : this.normDb; // 剛開始還不知道平常多大聲：只用最大音量保護

    // ---- 自動平均音量 + 壓縮（無自動補償放大）----
    if (S.autoLevel) {
      const want = clamp(S.target - longDb, -15, S.maxBoost);
      this.autoDb += (1 - Math.exp(-this.blockSec / 1.5)) * (want - this.autoDb);
      const thr = S.target + 6;
      const level = sDb + this.autoDb;
      const cw = level > thr ? -(level - thr) * (1 - 1 / 3) : 0;
      const tau = cw < this.compDb ? 0.05 : 0.3;
      this.compDb += (1 - Math.exp(-this.blockSec / tau)) * (cw - this.compDb);
    }

    // ---- 爆音偵測 ----
    let event = null;
    if (S.protect) {
      const pre = this.autoDb + this.compDb;
      const normal = longDb + this.autoDb;            // 平常播出的音量
      // 5 / 25 ms 的短音也跟平常的重音比較。剛過門檻時逐步介入，最多壓到平常 + 5 dB。
      const limit = longDb + S.allow;
      const burstThreshold = Math.max(limit + 4, this.normBurst + 6);
      const fastThreshold = Math.max(limit, this.normBurst + 2);
      const burstCut = burstDb > -40 ? Math.min(burstDb - limit - 1, (burstDb - burstThreshold) * 3) : 0;
      const fastCut = fDb > -40 ? Math.min(fDb - limit - 1, (fDb - fastThreshold) * 2) : 0;
      const enter = mDb > -40 && mDb > longDb + S.allow;
      if (enter) { this.inLoud = true; this.loudQuiet = 0; }
      else if (this.inLoud) {
        if (mDb > longDb + S.allow - 3) this.loudQuiet = 0;
        else if ((this.loudQuiet += this.blockSec) > 0.5) this.inLoud = false;
      }
      const predicted = mDb + pre;                     // 預測播出時的音量
      // 即使開頭還沒有平常音量，也讓短促爆音受到使用者上限的保護。
      const capCut = Math.max(predicted, burstDb + pre - 1) - S.ceiling;
      const allowed = Math.min(S.ceiling, normal + S.allow);
      const backToNormal = burstDb + pre < allowed - 1;
      // 100 ms 的響度在爆音結束後還會偏高，別讓它繼續壓住後面的對話。
      const cut = Math.max(this.inLoud ? predicted - allowed : 0, fastCut, burstCut, capCut);
      const need = clamp(-Math.min(cut, burstDb + pre + 2 - allowed), S.mode === 'duck' ? -30 : -6, 0);
      this.duckDb = Math.min(need, this.duckDb + (backToNormal ? 90 : 10) * this.blockSec);
      if (need < 0) {
        this.quietSince = 0;
        if (!this.inSpike && need <= -3) { // 只壓一點點的不算一次攔截
          // 剛偵測到時響度還在爬升，等 0.12 秒再回報實際的最大值（差不多就是聲音播出的時間）
          this.inSpike = true;
          this.ev = { at: this.t + 0.12, rise: 0, cut: 0 };
        }
        if (this.ev) {
          this.ev.rise = Math.max(this.ev.rise, Math.max(mDb, burstDb) - longDb);
          this.ev.cut = Math.max(this.ev.cut, -this.duckDb);
        }
      } else {
        if (!this.quietSince) this.quietSince = this.t;
        if (this.t - this.quietSince > 0.6) this.inSpike = false;
      }
    }

    if (this.ev && this.t >= this.ev.at) {
      event = { type: 'spike', rise: this.ev.rise, cut: this.ev.cut };
      this.ev = null;
    }

    // ---- 合計 + 峰值限制 ----
    let g = this.autoDb + this.compDb + this.duckDb;
    const pDb = AMP_DB(peak);
    if (pDb + g > PEAK_CEIL) g = PEAK_CEIL - pDb;
    return { g, event, mDb };
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const inp = inputs[0] && inputs[0].length ? inputs[0] : null;
    const n = out[0].length;
    const zeros = this.zeros || (this.zeros = new Float32Array(n));
    const chans = inp ? (inp.length === 1 ? [inp[0], inp[0]] : [inp[0], inp[1]]) : [zeros, zeros];
    const S = this.S;

    // 1) 分析剛進來的聲音，目標增益放進環狀表
    const { g, event, mDb } = this.analyze(inp ? chans.slice(0, inp.length === 1 ? 1 : 2) : [zeros], n);
    this.ri = (this.ri + 1) % this.ringLen;
    this.ring[this.ri] = g;

    // 2) 前瞻範圍內最小的增益 = 播出時要用的目標
    const Lmax = this.lx < 1 ? Math.max(this.L, this.Lold) : this.L;
    const nb = Math.min(this.ringLen - 1, Math.ceil(Lmax / BLOCK) + 1);
    // 只在播出前最後 40 ms 淡入保護，避免提前壓掉上一句話的尾音。
    const lead = Math.min(Lmax, Math.round(0.04 * this.sr));
    const firstBlock = this.lx < 1 ? 0 : Math.floor((Lmax - lead) / BLOCK);
    let target = 0, first = true;
    for (let k = firstBlock; k < nb; k++) {
      const v = this.ring[(this.ri - k + this.ringLen) % this.ringLen];
      if (first || v < target) { target = v; first = false; }
    }

    // 3) 逐取樣：寫入延遲線、讀出、平滑增益、輸出
    const size = this.size;
    const attack = 1 - Math.exp(-1 / Math.max(32, lead / 7));
    const release = 90 / this.sr;
    const lxStep = 1 / (0.02 * this.sr);
    const mixTarget = S.on ? 1 : 0;
    const mixStep = 1 / (0.03 * this.sr);
    const b0 = this.buf[0], b1 = this.buf[1];
    const o0 = out[0], o1 = out[1] || null;
    let outP = 0;
    for (let i = 0; i < n; i++) {
      const x0 = chans[0][i], x1 = chans[1][i];
      b0[this.w] = x0; b1[this.w] = x1;
      let r = this.w - this.L; if (r < 0) r += size;
      let d0 = b0[r], d1 = b1[r];
      if (this.lx < 1) {
        let ro = this.w - this.Lold; if (ro < 0) ro += size;
        d0 = b0[ro] * (1 - this.lx) + d0 * this.lx;
        d1 = b1[ro] * (1 - this.lx) + d1 * this.lx;
        this.lx = Math.min(1, this.lx + lxStep);
      }
      this.w = this.w + 1 === size ? 0 : this.w + 1;

      if (target < this.cur) this.cur += (target - this.cur) * attack;
      else this.cur = Math.min(target, this.cur + release);
      const gl = DB2LIN(this.cur);

      if (this.mix !== mixTarget) {
        this.mix = mixTarget > this.mix ? Math.min(1, this.mix + mixStep) : Math.max(0, this.mix - mixStep);
      }
      const m = this.mix;
      let y0 = d0 * gl * m + x0 * (1 - m);
      let y1 = d1 * gl * m + x1 * (1 - m);
      if (y0 > 0.995) y0 = 0.995; else if (y0 < -0.995) y0 = -0.995; // 最後保險
      if (y1 > 0.995) y1 = 0.995; else if (y1 < -0.995) y1 = -0.995;
      o0[i] = y0; if (o1) o1[i] = y1;
      outP += (y0 * y0 + y1 * y1) * 0.5;
    }
    this.outMeterP += this.aMeter * (outP / n - this.outMeterP);
    this.t += this.blockSec;

    if (event && S.on) this.port.postMessage(event);
    if (this.t - this.lastStats > 0.1) {
      this.lastStats = this.t;
      this.port.postMessage({
        type: 'stats',
        inDb: DB(this.inMeterP), outDb: DB(this.outMeterP), loudDb: mDb, normDb: this.normDb === null ? NaN : this.normDb,
        autoDb: this.autoDb + this.compDb, duckDb: this.duckDb, gainDb: this.cur, active: !!inp,
      });
    }
    return true;
  }
}

registerProcessor('earguard', EarGuardProcessor);
