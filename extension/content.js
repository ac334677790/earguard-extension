// EarGuard — content script
// 音訊路徑：影片 ─> MediaElementSource ─> AudioWorklet（前瞻延遲 + 量測 + 增益，見 worklet.js）─> 喇叭
// 即時增益由音訊執行緒計算；頁面只處理接線、預警和設定。
(() => {
  'use strict';
  if (window.__earGuardLoaded) return;
  window.__earGuardLoaded = true;

  // 使用者只調一個設定：最大音量（ceiling，存成 dB；設定面板顯示成 0～100 的數字）。
  // 另外固定保留「比這支影片平常大很多就壓」，小聲影片裡的大叫也會擋。其他舊版設定一律不用。
  const DEFAULTS = {
    enabled: true,
    ceiling: 0,        // 0 代表不設固定上限，仍保護突然大聲的段落
  };
  let S = { ...DEFAULTS };
  let settingsLoaded = false;

  const warning = chrome.i18n.getMessage('soon');
  const reducing = chrome.i18n.getMessage('protect');
  let keepHistory = false;
  chrome.storage.local.get({ keepHistory: false }, v => { keepHistory = v.keepHistory === true; });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.keepHistory) keepHistory = changes.keepHistory.newValue === true;
  });

  const siteOn = () => !!S.enabled;

  let ctx = null;
  let ready = null;           // Promise：AudioWorklet 載入完成
  let workletOk = true;
  const chains = new Map();   // HTMLMediaElement -> chain | null(無法處理)
  const hooking = new Set();  // 正在接線中的影片
  const pending = new Set();  // 等待使用者互動後才能啟動 AudioContext 的影片
  const stats = { blocked: 0 };

  function getCtx() {
    if (!ctx) {
      ctx = new AudioContext({ latencyHint: 'playback' });
      if (!ctx.audioWorklet) {
        workletOk = false;
        return ctx;
      }
      ready = ctx.audioWorklet.addModule(chrome.runtime.getURL('worklet.js'))
        .catch((e) => { workletOk = false; console.warn('[EarGuard] 無法載入音訊處理器，這個網頁不處理：', e); });
    }
    return ctx;
  }

  // 跨網域又沒有 CORS 的媒體，接進 Web Audio 會變成靜音 —— 這種直接跳過，絕不弄啞影片
  function canHook(el) {
    const src = el.currentSrc || el.src;
    if (!src) return false;
    if (src.startsWith('blob:') || src.startsWith('data:')) return true; // YouTube 等串流 (MSE)
    try {
      if (new URL(src, location.href).origin === location.origin) return true;
    } catch (e) { return false; }
    return el.crossOrigin != null;
  }

  function workletSettings() {
    return {
      on: siteOn(),
      autoLevel: false,   // 不動平常音量
      target: -20,
      maxBoost: 0,
      protect: true,
      ceiling: +S.ceiling, // 使用者設的最大音量
      allow: 4,            // 比這支影片平常比較大聲的程度再大約 1.3 倍以上，就只把超出的部分壓回來（固定，不給調）
      mode: 'duck',
      lookahead: 120,
    };
  }

  async function hook(el) {
    if (!settingsLoaded || chains.has(el) || hooking.has(el) || !siteOn() || !canHook(el)) return;
    hooking.add(el); // play / playing 會連續觸發，避免同一支影片接兩次
    try { await connect(el); } finally { hooking.delete(el); }
  }

  async function connect(el) {
    if (!window.isSecureContext || !window.AudioWorkletNode) return;
    const c = getCtx();
    await ready;
    if (!siteOn() || !workletOk || chains.has(el)) return;
    if (c.state !== 'running') {
      // 瀏覽器的自動播放規則：還沒互動前不能啟動音訊，先排隊（這段時間影片照常出聲）
      pending.add(el);
      c.resume().then(flushPending).catch(() => {});
      return;
    }
    pending.delete(el);

    let source, node;
    try {
      node = new AudioWorkletNode(c, 'earguard', {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
        channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers',
        processorOptions: { settings: workletSettings() },
      });
    } catch (e) {
      chains.set(el, null);
      return;
    }
    try {
      source = c.createMediaElementSource(el);
    } catch (e) {
      chains.set(el, null); // 網頁自己已經接過 Web Audio，跳過
      return;
    }
    source.connect(node);
    node.connect(c.destination);

    const ch = { el, node, last: null };
    node.port.onmessage = (e) => {
      const d = e.data;
      if (!d) return;
      if (d.type === 'stats') ch.last = d;
      else if (d.type === 'spike') onSpike(ch, d);
    };
    node.port.postMessage({ type: 'settings', s: workletSettings() });
    chains.set(el, ch);
  }

  function flushPending() {
    if (!ctx || ctx.state !== 'running') return;
    for (const el of [...pending]) {
      pending.delete(el);
      if (!el.paused) hook(el);
    }
  }

  function applyAll() {
    const s = workletSettings();
    for (const ch of chains.values()) if (ch) ch.node.port.postMessage({ type: 'settings', s });
  }

  // 載入媒體時先準備處理器，不等第一聲播出才下載模組。
  // 暫停中的媒體不接線，避免佔用網頁自己的 Web Audio 音源。
  function prepare(el) {
    if (!settingsLoaded || !siteOn() || !window.isSecureContext || !window.AudioWorkletNode || !canHook(el)) return;
    if (!el.paused) hook(el);
    else if (!ctx) getCtx();
  }

  function scan() {
    if (!siteOn()) return;
    document.querySelectorAll('video,audio').forEach(prepare);
  }

  function onSpike(ch, d) {
    if (!siteOn()) return;
    stats.blocked++;
    if (!keepHistory || chrome.extension.inIncognitoContext) return;
    chrome.runtime.sendMessage({
      type: 'eg-spike', vt: ch.el.currentTime, rise: d.rise, cut: d.cut,
    }).catch(() => {});
  }

  // ---------- 畫面提示（橫幅）----------
  // 即將大聲：「⚠️ 即將大聲 3 → 2 → 1」倒數；正在壓低：「🔉 保護中」，壓低結束就消失
  let toastHost = null, toastEl = null, bannerKind = null;
  function banner(text, kind, el) {
    if (!text) {
      if (toastEl && bannerKind) toastEl.classList.remove('show');
      bannerKind = null;
      return;
    }
    if (!toastHost) {
      toastHost = document.createElement('div');
      toastHost.style.cssText = 'all:initial;position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:2147483647;pointer-events:none;';
      const sh = toastHost.attachShadow({ mode: 'closed' });
      sh.innerHTML = `<style>
        .t{font:600 12px/1.35 system-ui,-apple-system,"Microsoft JhengHei","PingFang TC",sans-serif;color:#fff;
           background:rgba(18,20,28,.92);border:1px solid rgba(255,184,77,.7);box-shadow:0 4px 14px rgba(0,0,0,.35);
           padding:4px 10px;border-radius:8px;max-width:340px;white-space:nowrap;opacity:0;transform:translateY(-8px);
           transition:opacity .15s ease,transform .15s ease;font-variant-numeric:tabular-nums}
        .t.show{opacity:1;transform:none}
        .t.warn{border-color:#ff6b6b;background:rgba(60,14,14,.94)}
        .t.warn b{font-size:14px;margin-left:4px;color:#ff8f8f}
      </style><div class="t"></div>`;
      toastEl = sh.querySelector('.t');
    }
    let parent = document.fullscreenElement;
    if (!parent || parent instanceof HTMLMediaElement) parent = document.body || document.documentElement;
    if (toastHost.parentNode !== parent) parent.appendChild(toastHost);
    // 放在影片畫面的上方正中間（影片捲出畫面時，貼在視窗頂端）
    if (el && el.getBoundingClientRect) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        const vw = innerWidth || document.documentElement.clientWidth || 1e5;
        const vh = innerHeight || document.documentElement.clientHeight || 1e5;
        const top = Math.min(Math.max(r.top, 0) + 10, Math.max(14, vh - 60));
        const left = Math.max(Math.min(r.left + r.width / 2, vw - 120), Math.min(120, vw / 2));
        toastHost.style.top = top + 'px'; toastHost.style.left = left + 'px';
      }
    }
    if (kind === 'warn') {
      const m = /^(.*?)(\d+)$/.exec(text);
      toastEl.textContent = m ? m[1] : text;
      if (m) { const n = document.createElement('b'); n.textContent = m[2]; toastEl.append(n); }
    } else toastEl.textContent = text;
    toastEl.classList.toggle('warn', kind === 'warn');
    if (!bannerKind) { void toastEl.offsetWidth; toastEl.classList.add('show'); } // 先讓瀏覽器排版一次，淡入動畫才會出現
    bannerKind = kind;
  }

  const ALLOW = 4;    // 和 worklet 一樣
  const LEAD = 3;     // 最多提前幾秒提示（倒數 3、2、1）
  let pendingWarn = null;   // { el, at }：預計突然大聲的影片時間
  let guardText = '', guardUntil = 0;
  function tickBanner() {
    let text = null, kind = null, at = null;
    const now = performance.now();
    if (siteOn()) {
      for (const ch of chains.values()) {
        if (!ch || ch.el.paused || !ch.last) continue;
        if (ch.last.gainDb < -1.5 || ch.last.duckDb < -1.5) {
          guardText = '🔉 ' + reducing;
          guardUntil = now + 400;
        }
        if (now < guardUntil) { text = guardText; kind = 'guard'; at = ch.el; break; }
        if (pendingWarn && pendingWarn.el === ch.el) {
          const left = (pendingWarn.at - ch.el.currentTime) / (ch.el.playbackRate || 1);
          if (left > 0 && left <= LEAD + 0.5) { text = `⚠️ ${warning} ${Math.min(LEAD, Math.ceil(left))}`; kind = 'warn'; at = ch.el; break; }
          if (left <= -1 || left > LEAD + 2) pendingWarn = null; // 已經過了，或使用者往回拉
        }
      }
    }
    banner(text, kind, at);
  }
  setInterval(tickBanner, 100);

  // ---------- 提前提示：分析影片已經下載、還沒播到的聲音 ----------
  // MAIN world sends only 100 ms loudness levels. Never trust page messages as settings.
  const WARN_OVER = ALLOW + 2; // 比平常大約 1.5 倍以上才倒數提示（小一點的只壓、不吵你）
  const levels = new Map();
  function updatePrefetch() {
    if (!settingsLoaded) return;
    if (!siteOn()) { levels.clear(); resetWarnings(); }
    window.dispatchEvent(new Event(siteOn() ? 'earguard:enable' : 'earguard:disable'));
  }
  window.addEventListener('earguard:ready', updatePrefetch);
  let lastWarnAt = -1e9;
  function resetWarnings() {
    lastWarnAt = -1e9;
    pendingWarn = null;
    guardUntil = 0;
  }

  // 每 0.2 秒往後看（倒數中就不用再找）：有沒有「前面還正常、接著突然比平常大很多」的地方
  function checkAhead() {
    if (!levels.size || !siteOn() || pendingWarn) return;
    for (const ch of chains.values()) {
      if (!ch || ch.el.paused || !ch.last || !Number.isFinite(ch.last.normDb)) continue;
      const now = ch.el.currentTime, rate = ch.el.playbackRate || 1;
      const thr = ch.last.normDb + WARN_OVER;
      const from = Math.floor(now * 10) + 3, to = Math.floor((now + LEAD * rate) * 10);
      for (let k = from; k <= to; k++) {
        const v = levels.get(k);
        if (v === undefined || v < -40 || v <= thr) continue;
        let prev = -99; // 前 1 秒最大聲的地方；差不多大就不算「突然」
        for (let j = k - 10; j < k; j++) { const p = levels.get(j); if (p !== undefined && p > prev) prev = p; }
        if (prev > v - 6) continue;
        const at = k / 10;
        if (at <= lastWarnAt + 1.5) continue; // 這一段已經提示過
        lastWarnAt = at;
        pendingWarn = { el: ch.el, at };
        break;
      }
    }
  }
  setInterval(checkAhead, 200);

  window.addEventListener('message', (e) => {
    if (!settingsLoaded || !siteOn() || e.source !== window || e.origin !== location.origin) return;
    const d = e.data;
    if (!d || typeof d !== 'object') return;
    if (d.__earguard === 'reset') { levels.clear(); resetWarnings(); return; }
    if (d.__earguard !== 'levels' || !Number.isSafeInteger(d.start) || d.start < 0 ||
        !Array.isArray(d.levels) || d.levels.length > 600) return;
    for (let j = 0; j < d.levels.length; j++) {
      const v = d.levels[j];
      if (Number.isFinite(v) && v >= -130 && v <= 40) levels.set(d.start + j, v);
    }
    while (levels.size > 6000) levels.delete(levels.keys().next().value);
  });

  // ---------- 事件 ----------
  const onMediaEvent = (e) => {
    if (e.target instanceof HTMLMediaElement) hook(e.target);
  };
  const onMediaLoad = (e) => {
    if (e.target instanceof HTMLMediaElement) prepare(e.target);
  };
  document.addEventListener('loadstart', onMediaLoad, true);
  document.addEventListener('loadedmetadata', onMediaLoad, true);
  document.addEventListener('play', onMediaEvent, true);
  document.addEventListener('playing', onMediaEvent, true);
  // 重播和換片都重新啟動開場保護，普通跳轉只清倒數。
  const onMediaReset = (e) => {
    const ch = chains.get(e.target);
    if (!ch) return;
    resetWarnings();
    if (e.type === 'seeking' && e.target.currentTime > 0.1) return;
    ch.last = null;
    ch.node.port.postMessage({ type: 'reset' });
  };
  document.addEventListener('seeking', onMediaReset, true);
  document.addEventListener('emptied', onMediaReset, true);

  const onGesture = () => {
    if (!siteOn() || !ctx || !workletOk) return;
    if (ctx.state === 'suspended') ctx.resume().then(flushPending).catch(() => {});
    else flushPending();
  };
  window.addEventListener('pointerdown', onGesture, true);
  window.addEventListener('keydown', onGesture, true);

  chrome.storage.sync.get(DEFAULTS, (v) => {
    S = { enabled: v.enabled !== false, ceiling: Number.isFinite(v.ceiling) ? v.ceiling : DEFAULTS.ceiling };
    settingsLoaded = true;
    updatePrefetch();
    applyAll();
    scan();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    for (const k in changes) if (k in DEFAULTS) S[k] = changes[k].newValue;
    updatePrefetch();
    applyAll();
    scan();
  });

  // 給設定面板的即時數據
  chrome.runtime.onMessage.addListener((msg, sender, send) => {
    if (!msg || msg.type !== 'eg-stats') return;
    const list = [...chains.values()].filter((c) => c && c.last);
    if (!list.length) return; // 讓有影片的那個 frame 回答
    const ch = list.find((c) => !c.el.paused) || list[0];
    const r = ch.last;
    send({
      playing: !ch.el.paused,
      inDb: r.inDb,
      outDb: r.outDb,
      autoDb: r.autoDb,
      duckDb: r.duckDb,
      loudDb: r.loudDb,
      normDb: r.normDb,
      blocked: stats.blocked,
    });
  });
})();
