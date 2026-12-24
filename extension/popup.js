const DEFAULTS = { enabled: true, ceiling: 0 };

const $ = (id) => document.getElementById(id);
const t = key => chrome.i18n.getMessage(key);
document.documentElement.lang = chrome.i18n.getUILanguage();
for (const el of document.querySelectorAll('[data-text]')) el.textContent = t(el.dataset.text);
$('enabled').parentElement.title = t('toggle');
$('enabled').setAttribute('aria-label', t('toggle'));
$('cap').setAttribute('aria-label', t('cap'));
let S = { ...DEFAULTS };
let tabId = null;

// 數字 = 聽起來是全音量的幾成（每 10 dB 聽起來約差一倍）：50 = -10 dB，100 = 全音量
// 滑桿 15～65，最右一格（70）是「不限制」。叮聲最大只能清楚分辨到 65 左右
const UNLIMITED = 70;
const numToDb = (p) => (p >= UNLIMITED ? 0 : 10 * Math.log2(p / 100));
const dbToNum = (d) => Math.round(Math.pow(2, d / 10) * 100);
const dbToStep = (d) => Math.min(UNLIMITED, Math.max(15, Math.round(dbToNum(d) / 5) * 5));

function showCap(p) {
  $('play').disabled = !S.enabled || p >= UNLIMITED;
  $('capMark').hidden = p >= UNLIMITED;
  $('capVal').textContent = p >= UNLIMITED ? t('unlimited') : String(p);
  $('capMark').style.left = (p >= UNLIMITED ? 100 : p) + '%';
}

function render() {
  $('enabled').checked = S.enabled;
  $('main').classList.toggle('off', !S.enabled);
  $('cap').disabled = !S.enabled;
  const p = dbToStep(S.ceiling);
  $('cap').value = p;
  showCap(p);
}

function save(patch) {
  Object.assign(S, patch);
  chrome.storage.sync.set(patch);
  render();
}

$('enabled').addEventListener('change', (e) => save({ enabled: e.target.checked }));
// 版本號直接讀 manifest，確認裝的是不是最新版
try { $('ver').textContent = 'v' + chrome.runtime.getManifest().version; } catch (e) { /* ignore */ }

// 預覽只在使用者明確按下試聽時播放。
$('cap').addEventListener('input', e => showCap(+e.target.value));
$('cap').addEventListener('change', e => save({ ceiling: numToDb(+e.target.value) }));
$('play').addEventListener('click', () => preview(+$('cap').value));

// ---------- 試聽：「叮」一聲，大小就是設定的上限 ----------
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
// 用和 worklet 一樣的方式量「0.1 秒響度」的最大值（處理器就是拿這個和上限比）
function kMomentaryMax(chans, sr) {
  const [s1, s2] = kWeighting(sr);
  const n = chans[0].length, pw = new Float64Array(n);
  for (const x of chans) {
    let z1a = 0, z1b = 0, z2a = 0, z2b = 0;
    for (let i = 0; i < n; i++) {
      let v = x[i];
      let y = s1.b0 * v + z1a; z1a = s1.b1 * v - s1.a1 * y + z1b; z1b = s1.b2 * v - s1.a2 * y; v = y;
      y = s2.b0 * v + z2a; z2a = s2.b1 * v - s2.a1 * y + z2b; z2b = s2.b2 * v - s2.a2 * y;
      pw[i] += y * y / chans.length;
    }
  }
  const k = 1 - Math.exp(-1 / (sr * 0.1));
  let m = 0, max = 0;
  for (let i = 0; i < n; i++) { m += k * (pw[i] - m); if (m > max) max = m; }
  return 10 * Math.log10(max);
}

let actx = null, playing = null, playTimer = null, clip = null;
function makeDing(sr) {
  // 「叮」：清脆的鈴聲，很快敲響、慢慢消失
  const dur = 1.3, n = Math.floor(sr * dur);
  const parts = [[1046.5, 1, 0.45], [2093, 0.25, 0.25], [3140, 0.08, 0.15]]; // 頻率、大小、消失速度
  const x = new Float32Array(n);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    let v = 0;
    for (const [f, a, tau] of parts) v += a * Math.exp(-t / tau) * Math.sin(2 * Math.PI * f * t);
    v *= Math.min(1, t / 0.003);
    x[i] = v;
    peak = Math.max(peak, Math.abs(v));
  }
  for (let i = 0; i < n; i++) x[i] /= peak;
  const ch = [x, x];
  return { ch, n, dur, level: kMomentaryMax(ch, sr) };
}

async function preview(p) {
  if (!S.enabled || p >= UNLIMITED) return;
  if (!actx) actx = new AudioContext();
  if (actx.state !== 'running') { try { await actx.resume(); } catch (e) { /* ignore */ } }
  if (playing) { try { playing.stop(); } catch (e) { /* ignore */ } }
  const sr = actx.sampleRate;
  if (!clip) clip = makeDing(sr);
  const g = Math.min(0.95, Math.pow(10, (numToDb(p) - clip.level) / 20));
  const buf = actx.createBuffer(2, clip.n, sr);
  for (let c = 0; c < 2; c++) {
    const src = clip.ch[c], dst = buf.getChannelData(c);
    for (let j = 0; j < clip.n; j++) dst[j] = src[j] * g;
  }
  const node = actx.createBufferSource();
  node.buffer = buf;
  node.connect(actx.destination);
  node.start();
  playing = node;
  $('play').classList.add('on');
  clearTimeout(playTimer);
  playTimer = setTimeout(() => $('play').classList.remove('on'), 600);
}

// ---------- 攔截紀錄 ----------
const loudPct = (d) => Math.round(Math.pow(2, d / 10) * 100);
const times = (d) => { const x = Math.pow(2, d / 10); return x < 10 ? x.toFixed(1).replace(/\.0$/, '') : Math.round(x); };
const pad = (n) => String(n).padStart(2, '0');
const fmtVt = (s) => `${Math.floor(s / 60)}:${pad(Math.floor(s % 60))}`;
function fmtWhen(ms) {
  const d = new Date(ms), now = new Date();
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === now.toDateString() ? `${t('today')} ${hm}` : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}
// 點紀錄回到影片那一刻（YouTube 會跳到爆音前 3 秒）
function jumpUrl(e) {
  if (!/^[\w-]{11}$/.test(e.video || '') || !Number.isFinite(e.vt)) return null;
  return 'https://www.youtube.com/watch?v=' + e.video + '&t=' + Math.max(0, Math.floor(e.vt - 3)) + 's';
}

function renderLog(log) {
  const ul = $('log');
  ul.textContent = '';
  const today = new Date().toDateString();
  const nToday = log.filter((e) => new Date(e.at).toDateString() === today).length;
  $('logSum').textContent = log.length ? `${t('today')} ${nToday} · ${t('total')} ${log.length}` : t('none');

  for (const e of log.slice(0, 50)) {
    const li = document.createElement('li');
    const db = document.createElement('div');
    db.className = 'db';
    const b = document.createElement('b');
    b.textContent = `${t('reduced')} ${loudPct(-e.cut)}%`;
    db.append(b, e.rise > 0 ? `${t('rise')} ${times(e.rise)}×` : t('over'));
    const info = document.createElement('div');
    info.className = 'info';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = name.title = e.host;
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = `${fmtWhen(e.at)} · ${e.video ? 'YouTube' : t('media')} · ${fmtVt(e.vt)}`;
    info.append(name, meta);
    li.append(db, info);
    const url = jumpUrl(e);
    if (url) {
      li.className = 'link';
      li.tabIndex = 0;
      li.setAttribute('role', 'link');
      li.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') li.click(); });
      li.title = t('jump');
      li.addEventListener('click', () => chrome.tabs.create({ url }));
    }
    ul.append(li);
  }
}

async function refreshHistory() {
  const data = await chrome.storage.local.get({ keepHistory: false, events: [], log: [] });
  $('history').checked = data.keepHistory;
  const rows = data.keepHistory ? data.events : [];
  renderLog(rows);
  if (!data.keepHistory) $('logSum').textContent = t('noHistory');
  $('logClear').hidden = !rows.length && !data.log.length;
  $('legacy').hidden = !data.log.length;
}
async function historyAction(message) {
  try {
    const result = await chrome.runtime.sendMessage(message);
    if (!result?.ok) throw new Error();
    await refreshHistory();
  } catch {
    $('logSum').textContent = t('failed');
  }
}
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local') refreshHistory();
});
$('history').addEventListener('change', e => historyAction({ type: 'eg-history', on: e.target.checked }));
$('logClear').addEventListener('click', () => historyAction({ type: 'eg-clear' }));
refreshHistory();

// ---------- 即時狀態 ----------
function poll() {
  if (tabId == null) return;
  chrome.tabs.sendMessage(tabId, { type: 'eg-stats' }, (r) => {
    if (chrome.runtime.lastError || !r) {
      $('status').textContent = S.enabled ? t('idle') : t('off');
      $('nowBar').style.width = '0';
      $('nowVal').textContent = t('now') + ' —';
      return;
    }
    $('status').innerHTML = !S.enabled ? t('off')
      : r.playing ? `<b>● ${t('active')}</b> · ${t('count')} ${r.blocked}`
      : t('paused');
    const now = dbToNum(r.loudDb), after = dbToNum(r.loudDb + r.duckDb);
    $('nowBar').style.width = Math.min(100, after) + '%';
    $('nowVal').textContent = r.loudDb > -60
      ? `${t('now')} ${now}${r.duckDb < -0.5 ? ` → ${after}` : ''}`
      : t('now') + ' —';
  });
}

chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
  if (tab) tabId = tab.id;
  chrome.storage.sync.get(DEFAULTS, (v) => {
    S = { ...DEFAULTS, ...v };
    render();
    poll();
    setInterval(poll, 150);
  });
});
