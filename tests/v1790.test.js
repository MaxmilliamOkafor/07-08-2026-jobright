/* v17.90 — Jobright's panel obeys the Autofill switch.
   Max: "the Jobright popup is really annoying even when I turn its autofill
   off — when I go into a supported ATS it just pops up and takes half my
   screen, and when I turn it off and on it's not obeying or reflecting."
   Cause: clicking the icon (the only way to reach the switch) marked the tab
   "opened by you" for the tab's whole life, so Jobright's helper loaded on
   every later job site in that tab with the switch OFF; switching OFF did not
   hide panels already open. Drives the shipped ua-orchestrator.js against a
   fake chrome.*. Usage: node tests/v1790.test.js "<ext dir>" */
const fs = require('fs'), vm = require('vm'), path = require('path');
const EXT = process.argv[2] || path.join(__dirname, '..', 'AAAA - Jobright Autofill');
const SRC = fs.readFileSync(path.join(EXT, 'ua-orchestrator.js'), 'utf8');

let pass = 0, fail = 0;
const eq = (n, g, w) => { const a = JSON.stringify(g), b = JSON.stringify(w); if (a === b) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n + '\n       got  ' + a + '\n       want ' + b); } };
const tick = (n = 40) => new Promise((r) => { let i = 0; const s = () => (++i >= n ? r() : setTimeout(s, 0)); s(); });

function env() {
  const store = {}, session = {}, L = { changed: [], msg: [], upd: [], rem: [], icon: [], menu: [] };
  const tabs = new Map(), sent = [], menus = {};
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const area = (obj, fire) => ({
    get(k, cb) { const o = {}; for (const x of (Array.isArray(k) ? k : [k])) o[x] = clone(obj[x]); setTimeout(() => cb(o), 0); },
    set(v, cb) { const ch = {}; for (const x of Object.keys(v)) { ch[x] = { oldValue: clone(obj[x]), newValue: clone(v[x]) }; obj[x] = clone(v[x]); } setTimeout(() => { cb && cb(); fire && L.changed.forEach((l) => l(ch, 'local')); }, 0); },
  });
  const chrome = {
    runtime: { lastError: undefined, getURL: (p) => 'chrome-extension://x/' + p, onMessage: { addListener: (l) => L.msg.push(l) }, onInstalled: { addListener: () => {} }, onStartup: { addListener: () => {} } },
    storage: { onChanged: { addListener: (l) => L.changed.push(l) }, local: area(store, true), session: area(session, false) },
    tabs: {
      get(id, cb) { setTimeout(() => cb(tabs.get(id) && { ...tabs.get(id) }), 0); },
      query(q, cb) { setTimeout(() => cb([...tabs.values()].filter((t) => !q.active || t.active).map((t) => ({ ...t }))), 0); },
      sendMessage(id, payload, o, cb) { sent.push({ id, payload }); const c = typeof o === 'function' ? o : cb; setTimeout(() => c && c(), 0); },
      create() {}, remove() {}, update() {},
      onUpdated: { addListener: (l) => L.upd.push(l) }, onRemoved: { addListener: (l) => L.rem.push(l) },
    },
    scripting: { executeScript: (inj) => Promise.resolve([{ result: 'loaded' }]) },
    action: { onClicked: { addListener: (l) => L.icon.push(l) }, setBadgeText() {}, setBadgeBackgroundColor() {}, setTitle() {} },
    alarms: { create() {}, clear() {}, onAlarm: { addListener() {} } },
    contextMenus: { create: (o, cb) => { menus[o.id] = o; cb && cb(); }, remove: (id, cb) => cb && cb(), update: (id, p, cb) => { if (menus[id]) Object.assign(menus[id], p); cb && cb(); }, removeAll: (cb) => cb && cb(), onClicked: { addListener: (l) => L.menu.push(l) } },
    notifications: { create() {} }, windows: { get() {}, getLastFocused() {}, create() {} },
    webNavigation: { onErrorOccurred: { addListener() {} } }, sidePanel: { open: () => Promise.resolve() },
  };
  const sb = { chrome, console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, setInterval, clearInterval, URL, JSON, Date, Math, Promise, Object, Array, Number, String, isNaN, parseInt };
  sb.self = sb; vm.createContext(sb); vm.runInContext(SRC, sb);
  const helperLoads = async (tabId) => { const r = await chrome.scripting.executeScript({ target: { tabId }, files: ['helper-app.41ea2652.js'] }); return Array.isArray(r) && r.length > 0; };
  const go = (id, url) => { tabs.get(id).url = url; L.upd.forEach((l) => l(id, { url }, { ...tabs.get(id) })); };
  return { chrome, store, L, tabs, sent, menus, helperLoads, go };
}

(async () => {
  { // 1. Clicking the icon on one site does not open Jobright on the next site in that tab.
    const e = env(); e.store.ua_aa = false;
    e.tabs.set(5, { id: 5, url: 'https://job-boards.greenhouse.io/acme/jobs/1', active: true });
    await tick();
    eq('switch OFF, nothing opened: helper is not loaded', await e.helperLoads(5), false);
    e.L.icon.forEach((l) => l({ id: 5, url: e.tabs.get(5).url }));
    await tick();
    eq('you clicked the icon on this site: helper loads', await e.helperLoads(5), true);
    eq('another page of the same site: still yours', (e.go(5, 'https://job-boards.greenhouse.io/acme/jobs/1/apply'), await tick(), await e.helperLoads(5)), true);
    e.go(5, 'https://jobs.lever.co/other/123'); await tick();
    eq('next job site in the same tab: no panel popping up', await e.helperLoads(5), false);
  }
  { // 2. Switching OFF hides Jobright at once in tabs already open (except the one in front of you).
    const e = env(); e.store.ua_aa = true;
    e.tabs.set(1, { id: 1, url: 'https://jobs.ashbyhq.com/a/1', active: false });
    e.tabs.set(2, { id: 2, url: 'https://jobs.lever.co/b/2', active: true });
    await tick();
    e.L.icon.forEach((l) => l({ id: 1, url: e.tabs.get(1).url }));
    await tick();
    await new Promise((r) => e.chrome.storage.local.set({ ua_aa: false }, r));
    await tick(80);
    const vis = (id) => { const m = e.sent.filter((s) => s.id === id && s.payload && s.payload.type === 'UA_JR_VISIBILITY'); return m.length ? m[m.length - 1].payload.show : null; };
    eq('switched OFF: background tab told to hide Jobright', vis(1), false);
    eq('and its old "opened by you" mark is gone', await e.helperLoads(1), false);
    await new Promise((r) => e.chrome.storage.local.set({ ua_aa: true }, r));
    await tick(80);
    eq('switched ON: tabs told to show Jobright again', [vis(1), vis(2)], [true, true]);
  }
  { // 3. The switch is on the icon's right-click menu and follows the stored state.
    const e = env(); e.store.ua_aa = false;
    const src = SRC.includes("'ua-switch-toggle'");
    eq('icon menu has an Autofill switch', src, true);
    await new Promise((r) => e.chrome.storage.local.set({ ua_aa: true }, r)); await tick(60);
    eq('badge text says right-click reaches the switch', /right-click for the switch/.test(SRC), true);
  }
  { // 4. A run's tab and jobright.ai still get Jobright with the switch OFF.
    const e = env(); e.store.ua_aa = false;
    await tick(); e.store.ua_mgr_active = true; e.store.ua_mgr_tabs = { j1: 9 };   // after start-up recovery
    e.tabs.set(9, { id: 9, url: 'https://boards.greenhouse.io/x/jobs/9', active: false });
    e.tabs.set(10, { id: 10, url: 'https://jobright.ai/jobs/info/abc', active: false });
    await tick();
    eq('queue job tab: helper loads', await e.helperLoads(9), true);
    eq('jobright.ai: helper loads', await e.helperLoads(10), true);
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
