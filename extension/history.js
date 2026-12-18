// One writer across frames. Never persist a raw URL, page title or query string.
'use strict';

function makeEntry(msg, sender) {
  if (sender.tab?.incognito || ![msg.vt, msg.rise, msg.cut].every(Number.isFinite)) return null;
  let url;
  try { url = new URL(sender.url); } catch { return null; }
  if (!['https:', 'http:'].includes(url.protocol)) return null;
  const entry = {
    at: Date.now(), host: url.hostname,
    vt: Math.max(0, Math.round(msg.vt * 10) / 10),
    rise: Math.round(msg.rise), cut: Math.round(msg.cut),
  };
  const id = url.searchParams.get('v');
  if (url.protocol === 'https:' && /^(?:www\.|m\.)?youtube\.com$/.test(url.hostname)
      && url.pathname === '/watch' && /^[\w-]{11}$/.test(id || '')) entry.video = id;
  return entry;
}

async function handle(msg, sender) {
  const local = chrome.storage.local;
  if (sender.url === chrome.runtime.getURL('popup.html')) {
    if (msg.type === 'eg-clear' || msg.type === 'eg-history') {
      const patch = {};
      if (msg.type === 'eg-history') patch.keepHistory = msg.on === true;
      if (!patch.keepHistory) Object.assign(patch, { events: [], log: [] });
      await local.set(patch);
    }
    return;
  }
  if (msg.type !== 'eg-spike' || !sender.tab) return;
  const { keepHistory, events } = await local.get({ keepHistory: false, events: [] });
  if (keepHistory !== true) return;
  const entry = makeEntry(msg, sender);
  if (entry) await local.set({ events: [entry, ...events].slice(0, 200) });
}

let writes = Promise.resolve();
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !['eg-spike','eg-history','eg-clear'].includes(msg?.type)) return;
  writes = writes.then(() => handle(msg, sender)).then(
    () => respond({ ok: true }), () => respond({ ok: false })
  );
  return true;
});
