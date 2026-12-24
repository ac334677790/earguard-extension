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
// 第一聲要同時有很高的原始能量和加權響度才介入，避免單一尖峰或齒音觸發。
const OPEN_TRIGGER = -8.5;
const OPEN_WINDOW = 0.12;
const EARLY_BURST_DB = -11; // 暫估基準只用來擋明顯強音
const OPEN_DB = -16;
const OPEN_HOLD = 0.6;
const OPEN_RELEASE = 4; // dB / 秒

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
      protect: true, ceiling: 0, allow: 4, mode: 'duck', lookahead: 120,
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
    this.normDb = null; this.startDb = null; this.tick = 0; this.sinceNorm = 0;
    this.openSeconds = 0;
    this.openHot = false;
    this.rawBurstP = 0;
    // 另看最近 2.4 秒，讓小聲開場後的旁白能建立自己的基準。
    this.recent = new Float32Array(24).fill(-120);
    this.recentBurst = new Float32Array(24);
    this.recentI = 0;
    this.sorted = new Float32Array(this.hist.length);
    this.fadeFrom = null;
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
    this.histN = this.histI = this.tick = this.sinceNorm = 0;
    this.recent.fill(-120); this.recentI = 0; this.fadeFrom = null;
    this.binMax = -120; this.normBurst = null;
    this.normDb = this.startDb = null;
    this.openSeconds = 0;
    this.openHot = false;
    this.rawBurstP = 0;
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

  // 每 100 ms 檢查一次。只用持續高於原基準的有效聲音，容許語句停頓。
  learnTransition(level, peak, limit) {
    this.recent[this.recentI] = level;
    this.recentBurst[this.recentI] = peak;
    this.recentI = (this.recentI + 1) % this.recent.length;
    if (level <= limit) return false;

    // 旁白有停頓，連續超出門檻的樣本不一定夠多。另看短音比該格響度突出的次數。
    let n = 0, raised = 0, accents = 0, raisedAccents = 0;
    for (let i = 0; i < this.recent.length; i++) {
      const db = this.recent[i];
      if (db <= -45) continue;
      const accent = this.recentBurst[i] > db + 3;
      if (accent) accents++;
      if (db > limit) {
        raised++;
        if (accent) raisedAccents++;
      }
      this.sorted[n++] = db;
    }
    const varied = n >= 10 && accents >= 6 && raisedAccents >= 3;
    if (raised < 12 && !varied) return false;
    if (!varied) {
      n = 0;
      for (const db of this.recent) if (db > limit) this.sorted[n++] = db;
    }
    const levels = this.sorted.subarray(0, n);
    levels.sort();
    const low = levels[Math.floor((n - 1) * 0.2)];
    const high = levels[Math.ceil((n - 1) * 0.8)];
    // 持續強音，或比原本高很多且幾乎沒有起伏的長音，不能只因響了夠久就放開。
    // 有明顯強弱變化的音樂，等回到較小聲的拍點才換基準。
    const base = this.normDb ?? this.startDb;
    // 只有重音變大、整段中位數沒有上升，就繼續沿用舊基準。
    if (high <= limit || levels[Math.floor(n / 2)] <= base + 1) return false;
    if (high > -15 && high > base + 6) {
      if (low > -16 || high - low < 5 || level > -16) return false;
      // 喇叭剛停時，尾音和恢復的旁白也會有強弱差。確認有分開的強拍才當成音樂。
      let beats = 0, inBeat = false;
      for (let i = 0; i < this.recent.length; i++) {
        const db = this.recent[(this.recentI + i) % this.recent.length];
        if (db >= high - 1.5 && !inBeat) { beats++; inBeat = true; }
        else if (db < high - 4) inBeat = false;
      }
      if (beats < 3) return false;
    }
    if (high > -20 && high > base + 14 && high - low < 3) return false;

    // 排除夾在對話裡的單次高峰，再用這段聲音重建兩種基準。
    if (levels[9] > high + 3) return false; // 去掉極端值後仍需至少 10 筆
    this.histN = 0;
    for (let i = 0; i < this.recent.length; i++) {
      const db = this.recent[i];
      if (db <= (varied ? -45 : limit) || db > high + 3) continue;
      this.hist[this.histN] = db;
      this.burstHist[this.histN++] = this.recentBurst[i];
    }
    this.histI = this.histN;
    this.recent.fill(-120);
    this.fadeFrom = limit;
    this.inLoud = false;
    this.loudQuiet = 0;
    return true;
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
    this.rawBurstP += this.aBurst * (raw - this.rawBurstP);
    const rawBurstDb = DB(this.rawBurstP);
    // 只檢查最初 120 ms 的有效聲音。普通開場不套上限，強音退去也立即撤掉上限。
    if (this.openSeconds < OPEN_WINDOW && Math.min(burstDb, rawBurstDb) > OPEN_TRIGGER) this.openHot = true;
    if (burstDb < -13 || rawBurstDb < -14) this.openHot = false;
    let opening = Infinity;
    if (this.openHot) {
      opening = OPEN_DB + Math.max(0, this.openSeconds - OPEN_HOLD) * OPEN_RELEASE;
      if (opening >= 0) { this.openHot = false; opening = Infinity; }
    }
    if ((this.openSeconds < OPEN_WINDOW || this.openHot) && burstDb > -45) this.openSeconds += this.blockSec;
    // 一般音量和可能的新段落分開記錄，避免把持續喇叭聲混入平常音量。
    this.binMax = Math.max(this.binMax, burstDb);
    if ((this.tick += this.blockSec) >= 0.1) {
      this.tick -= 0.1;
      const reference = this.normDb ?? this.startDb;
      const limit = reference === null ? Infinity : Math.max(-40, reference + S.allow);
      // 排除停頓時仍在衰減的響度，避免把說話音量估得太低。
      const active = mDb > -45 && fDb > mDb - 3;
      const voiced = mDb > -45 && this.binMax > mDb + 3;
      const changed = this.learnTransition(active || voiced ? mDb : -120, this.binMax, limit);
      const earlySpike = this.normDb === null && this.startDb !== null && this.binMax > Math.max(EARLY_BURST_DB, this.startDb + 7);
      // 第一聲就是喇叭時，別把它當成往後整支影片的平常音量。
      const hotStart = this.openHot && this.startDb === null;
      if (active && !hotStart && !earlySpike && !this.inLoud && (this.normDb === null || mDb <= limit)) {
        this.burstHist[this.histI] = this.binMax;
        this.hist[this.histI] = mDb; this.histI = (this.histI + 1) % 300;
        if (this.histN < 300) this.histN++;
        // 相鄰兩格都變響才快速抬高暫估值。單次爆音即使落在分格邊界也不會抬高自己的門檻。
        if (this.normDb === null) {
          const confirmed = this.histN > 1 ? Math.min(this.binMax, this.burstHist[this.histN - 2]) : this.binMax;
          this.startDb = Math.max(this.startDb ?? -36, confirmed + 4);
        }
      }
      this.binMax = -120;
      if (this.histN >= 10 && (changed || this.normDb === null || ++this.sinceNorm >= 5)) {
        this.sinceNorm = 0;
        const a = this.sorted.subarray(0, this.histN);
        a.set(this.hist.subarray(0, this.histN));
        a.sort(); // Float32Array 依數值排序，不產生新陣列（音訊執行緒裡少做記憶體配置）
        this.normDb = a[Math.floor((this.histN - 1) * 0.9)];
        a.set(this.burstHist.subarray(0, this.histN));
        a.sort();
        this.normBurst = a[Math.floor((this.histN - 1) * 0.95)];
      }
    }
    const longDb = this.normDb ?? this.startDb ?? 99;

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
      // 頭幾個音節還不足以估計平常音量。普通重音只檢查使用者上限，保留明顯爆音的保護。
      const earlyNormal = this.normDb === null && (burstDb < EARLY_BURST_DB || rawBurstDb < EARLY_BURST_DB - 1);
      // 5 / 25 ms 的短音也跟平常的重音比較。剛過門檻時逐步介入，最多壓到平常 + 5 dB。
      const limit = earlyNormal ? Infinity : longDb + S.allow;
      const normalPeak = this.normBurst ?? longDb;
      const burstThreshold = Math.max(limit + 4, normalPeak + 6);
      const fastThreshold = Math.max(limit, normalPeak + 2);
      const burstCut = burstDb > -40 ? Math.min(burstDb - limit - 1, (burstDb - burstThreshold) * 3) : 0;
      const fastCut = fDb > -40 ? Math.min(fDb - limit - 1, (fDb - fastThreshold) * 2) : 0;
      const enter = mDb > -40 && mDb > limit;
      if (enter) { this.inLoud = true; this.loudQuiet = 0; }
      else if (this.inLoud) {
        if (mDb > limit - 3) this.loudQuiet = 0;
        else if ((this.loudQuiet += this.blockSec) > 0.5) this.inLoud = false;
      }
      const predicted = mDb + pre;                     // 預測播出時的音量
      // 即使開頭還沒有平常音量，也讓短促爆音受到使用者上限的保護。
      const ceiling = Math.min(S.ceiling < 0 ? S.ceiling : Infinity, opening);
      const capCut = Math.max(predicted, burstDb + pre - 1) - ceiling;
      const allowed = Math.min(ceiling, limit + this.autoDb);
      const backToNormal = burstDb + pre < allowed - 1;
      // 100 ms 的響度在爆音結束後還會偏高，別讓它繼續壓住後面的對話。
      const cut = Math.max(this.inLoud ? predicted - allowed : 0, fastCut, burstCut, capCut);
      const need = clamp(-Math.min(cut, burstDb + pre + 2 - allowed), S.mode === 'duck' ? -30 : -6, 0);
      // 在新段落平順恢復，不把正在播放的聲音突然放大。回到舊音量時則快速恢復。
      if (this.fadeFrom !== null && (burstDb < this.fadeFrom || need <= this.duckDb)) this.fadeFrom = null;
      const releaseRate = this.fadeFrom !== null ? 12 : backToNormal ? 90 : 10;
      this.duckDb = Math.min(need, this.duckDb + releaseRate * this.blockSec);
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
