/**
 * ua-orchestrator.js — background (service-worker) queue engine for the
 * CSV bulk-apply automation. Loaded from `static/background/index.js` with a
 * single appended `importScripts()` line; nothing in Jobright's own bundle is
 * modified, so a future Jobright patch can be dropped in and re-appended.
 *
 * WHY IT LIVES HERE
 * -----------------
 * Previously the whole orchestrator ran inside ua-queue.html (the side panel).
 * Chrome destroys a side-panel document the moment the panel is closed, so
 * closing the panel — or letting Chrome collapse it — killed the run mid-way:
 * job tabs were left open, jobs stayed stuck on `applying` forever, and nothing
 * ever opened the next tab. Running the engine in the service worker fixes that
 * class of failure outright: the panel is now only a view, and the run survives
 * the panel closing, the manager tab closing, and service-worker restarts
 * (all state is in chrome.storage.local, and a chrome.alarms heartbeat rebuilds
 * the in-memory view and refills slots after every restart).
 *
 * STORAGE PROTOCOL (chrome.storage.local) — shared with ua-queue.js + ua-enhancement.js
 *   ua_q               : Job[]                       the queue itself
 *   ua_mgr_active      : boolean                     a run is in progress
 *   ua_mgr_paused      : boolean                     run is paused (no new tabs open)
 *   ua_mgr_concurrency : number 1..8                 parallel background tabs
 *   ua_mgr_settings    : { skipApplied, tailor, jobTimeoutMs, interJobDelayMs }
 *   ua_mgr_tabs        : { [jobId]: tabId }          tabs WE own (persisted)
 *   ua_mgr_advance     : { id, status, ts }          last terminal result (legacy channel)
 *   ua_mgr_log         : string[]                    ring buffer rendered by the panel
 *   ua_mgr_run         : { startedAt, total }        current run summary
 *
 * Job.status: pending | applying | done | failed | timeout | skipped
 */
/* eslint-env serviceworker */
(function () {
  'use strict';

  if (self.__uaOrchestratorLoaded) return;
  self.__uaOrchestratorLoaded = true;

  const K = {
    Q: 'ua_q',
    ACTIVE: 'ua_mgr_active',
    PAUSED: 'ua_mgr_paused',
    CONC: 'ua_mgr_concurrency',
    SETTINGS: 'ua_mgr_settings',
    TABS: 'ua_mgr_tabs',
    ADVANCE: 'ua_mgr_advance',
    LOG: 'ua_mgr_log',
    RUN: 'ua_mgr_run',
    OLD_RUNNER: 'ua_qa',      // the legacy in-page single-tab runner — mutually exclusive
    WIN: 'ua_run_window',     // the one window a run's tabs live in
  };

  /* ── NOTHING IN THIS WORKER TAKES THE FRONT DURING A RUN ────────────────────
     We share the service worker with Jobright's own code, and Jobright 1.24.0
     brings tabs to the front by itself in the middle of an application: its
     resume tailor switches back to the job tab when it closes, and its JobScore
     flow opens a new tab in front. During an automated run that is exactly the
     "it keeps switching tabs, it's messing up my use of my PC" complaint. So
     while a run is active, every tab this worker opens or updates stays in the
     background — whoever asked for it. Outside a run nothing is changed, and
     Jobright behaves exactly as shipped. Their files stay verbatim. */
  let _runOn = false;
  const refreshRunOn = () => {
    try { chrome.storage.local.get([K.ACTIVE, K.OLD_RUNNER], (d) => { void chrome.runtime.lastError; _runOn = !!(d && (d[K.ACTIVE] === true || d[K.OLD_RUNNER] === true)); }); } catch (_) {}
  };
  refreshRunOn();
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && (changes[K.ACTIVE] || changes[K.OLD_RUNNER])) refreshRunOn();
    });
  } catch (_) {}
  // Our own one exception: a swap may stay in front if the tab it replaces was.
  const ALLOW_FRONT = '__uaAllowFront';
  // Marks a tab WE open, so the adoption below never mistakes it for Jobright's.
  const OWN = '__uaOwn';
  const JOBRIGHT_URL_RE = /^https?:\/\/([a-z0-9-]+\.)*jobright\.ai(\/|$)/i;
  /* ── A JOB ON A JOBRIGHT PAGE, AND JOBRIGHT'S OWN APPLY TAB ─────────────────
     A CSV row that is a Jobright job link opens jobright.ai in the job tab, and
     pressing Apply there makes Jobright's worker open the employer's site in a
     NEW tab. The run never followed it: the application in the new tab sat
     unfilled, the Jobright tab stayed behind, and every job added one more —
     "why so many tabs, after each submission do you keep opening Jobright".
     The content script now goes to the employer's link in the same tab. If
     Jobright opens its tab anyway, the run adopts it: the job moves to the new
     tab (re-mapped FIRST, so closing the old one is not read as the job tab
     being closed and the job is not put back in the queue), and the Jobright
     tab it left is closed. */
  async function adoptJobrightChild(child) {
    const map = (await get(K.TABS)) || {};
    const owners = Object.entries(map).map(([jobId, id]) => ({ jobId, id }));
    const runner = await get('ua_runner_tab');
    if (typeof runner === 'number') owners.push({ jobId: null, id: runner });
    for (const o of owners) {
      if (o.id === child.id) return false;
      const t = await new Promise((res) => { try { chrome.tabs.get(o.id, (v) => { void chrome.runtime.lastError; res(v || null); }); } catch (_) { res(null); } });
      if (!t || !JOBRIGHT_URL_RE.test(t.pendingUrl || t.url || '')) continue;
      if (o.jobId) { map[o.jobId] = child.id; await set({ [K.TABS]: map }); }
      else await set({ ua_runner_tab: child.id });
      log('Jobright opened the application in a new tab — the run continues there and its Jobright tab is closed', 'info');
      try { chrome.tabs.remove(o.id, () => void chrome.runtime.lastError); } catch (_) {}
      return true;
    }
    return false;
  }
  /* ── JOBRIGHT WHEN YOU WANT IT ─────────────────────────────────────────────
     "Even when Fully Automated is off it still fires autofill and opens the
     sidebar — sometimes I don't want to use Jobright." The toggle gated OUR
     automation, but Jobright's own helper still loaded itself on every page it
     supports, opened its panel and ran its pre-autofill. So the helper is now
     loaded into a tab only when:
       • Fully Automated is ON, or
       • a run owns the tab (Queue Manager job tab, or the single-tab runner), or
       • you opened Jobright on that tab yourself — its toolbar icon, or
         right-click → "Open Jobright on this page" (which works on ANY page, not
         just the ATS sites Jobright recognises), or
       • the page is jobright.ai itself.
     Otherwise the load is skipped and the page is left exactly as it was. */
  /* v17.90: "opened by you" lasts for that SITE in that tab, not for the tab's
     whole life. Before, clicking the icon once (the only way to reach the
     Autofill switch) marked the tab for good, so Jobright's panel popped up —
     and its own pre-fill ran — on every job site you went to next in that tab,
     with the switch OFF. Now going to another site ends it, and switching OFF
     ends it in every tab but the one you are looking at. */
  const USER_OPEN_KEY = 'ua_jr_user_open';
  const _userOpened = new Map();            // tabId -> site (host) you opened Jobright on
  const sessionArea = () => (chrome.storage && chrome.storage.session) || null;
  const siteOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch (_) { return ''; } };
  function saveUserOpened() {
    const area = sessionArea();
    if (!area) return;
    const m = {}; for (const [k, v] of _userOpened) m[k] = v;
    try { area.set({ [USER_OPEN_KEY]: m }, () => void chrome.runtime.lastError); } catch (_) {}
  }
  let _userOpenedLoaded = null;
  function loadUserOpened() {
    if (_userOpenedLoaded) return _userOpenedLoaded;
    _userOpenedLoaded = new Promise((res) => {
      const area = sessionArea();
      if (!area) return res();
      try {
        area.get(USER_OPEN_KEY, (d) => {
          void chrome.runtime.lastError;
          const m = (d && d[USER_OPEN_KEY]) || {};
          // A mark from before v17.90 (true, no site) is dropped: it was the bug.
          for (const k of Object.keys(m)) if (typeof m[k] === 'string' && m[k] && !_userOpened.has(+k)) _userOpened.set(+k, m[k]);
          res();
        });
      } catch (_) { res(); }
    });
    return _userOpenedLoaded;
  }
  function markUserOpened(tabId, url) {
    if (typeof tabId !== 'number') return;
    const put = (u) => { const site = siteOf(u); if (!site) return; _userOpened.set(tabId, site); saveUserOpened(); };
    if (url) { put(url); return Promise.resolve(); }
    return new Promise((res) => { try { chrome.tabs.get(tabId, (t) => { void chrome.runtime.lastError; if (t) put(t.url || t.pendingUrl || ''); res(); }); } catch (_) { res(); } });
  }
  function forgetUserOpened(tabId) {
    if (_userOpened.delete(tabId)) saveUserOpened();
  }
  async function userOpenedHere(tabId, url) {
    await loadUserOpened();
    const site = _userOpened.get(tabId);
    return !!site && site === siteOf(url);
  }
  async function jobrightAllowedIn(tabId, url) {
    if (JOBRIGHT_URL_RE.test(url || '')) return true;
    if (await userOpenedHere(tabId, url)) return true;
    const d = await new Promise((r) => { try { chrome.storage.local.get(['ua_aa', K.ACTIVE, K.TABS, K.OLD_RUNNER, 'ua_runner_tab'], (v) => { void chrome.runtime.lastError; r(v || {}); }); } catch (_) { r({}); } });
    if (d.ua_aa === true) return true;
    if (d[K.ACTIVE] === true && Object.values(d[K.TABS] || {}).includes(tabId)) return true;
    if (d[K.OLD_RUNNER] === true && d.ua_runner_tab === tabId) return true;
    return false;
  }
  self.__uaJobrightAllowedIn = jobrightAllowedIn;
  self.__uaMarkUserOpened = markUserOpened;
  /* Tell every tab whether Jobright's panel may show there right now, so the
     switch takes effect at once in tabs already open: OFF hides the panel (and
     stops Jobright's own pre-fill) wherever you did not open it on that site;
     ON shows it again. */
  async function broadcastJobrightVisibility() {
    try {
      const tabs = await new Promise((r) => { try { chrome.tabs.query({}, (v) => { void chrome.runtime.lastError; r(v || []); }); } catch (_) { r([]); } });
      for (const t of tabs) {
        const url = t.url || t.pendingUrl || '';
        if (typeof t.id !== 'number' || !/^https?:/i.test(url)) continue;
        const show = await jobrightAllowedIn(t.id, url);
        try { chrome.tabs.sendMessage(t.id, { type: 'UA_JR_VISIBILITY', show }, () => void chrome.runtime.lastError); } catch (_) {}
      }
    } catch (_) {}
  }
  self.__uaBroadcastJobrightVisibility = broadcastJobrightVisibility;
  async function onSwitchedOff() {
    // Keep only the tab in front of you (you may have just flipped the switch there).
    let keep = null;
    try { const [t] = await new Promise((r) => chrome.tabs.query({ active: true, lastFocusedWindow: true }, (v) => { void chrome.runtime.lastError; r(v || []); })); keep = t && t.id; } catch (_) {}
    await loadUserOpened();
    let changed = false;
    for (const id of [..._userOpened.keys()]) if (id !== keep) { _userOpened.delete(id); changed = true; }
    if (changed) saveUserOpened();
    await broadcastJobrightVisibility();
  }
  self.__uaOnSwitchedOff = onSwitchedOff;
  try {
    if (chrome.scripting && chrome.scripting.executeScript) {
      const rawExec = chrome.scripting.executeScript.bind(chrome.scripting);
      chrome.scripting.executeScript = function (inj, done) {
        const files = (inj && Array.isArray(inj.files)) ? inj.files : [];
        const tabId = inj && inj.target && inj.target.tabId;
        if (typeof tabId !== 'number' || !files.some((f) => /helper-app\./.test(String(f)))) return done === undefined ? rawExec(inj) : rawExec(inj, done);
        const p = (async () => {
          let url = '';
          try { const t = await new Promise((r) => chrome.tabs.get(tabId, (v) => { void chrome.runtime.lastError; r(v); })); url = (t && (t.url || t.pendingUrl)) || ''; } catch (_) {}
          if (await jobrightAllowedIn(tabId, url)) return rawExec(inj);
          // A run may not have recorded a brand-new job tab yet: look once more.
          if (_runOn) { await new Promise((r) => setTimeout(r, 1500)); if (await jobrightAllowedIn(tabId, url)) return rawExec(inj); }
          return [];   // autofill is OFF and you did not open Jobright on this site
        })();
        if (done !== undefined) { p.then((r) => done(r), () => done([])); return undefined; }
        return p;
      };
    }
    // Jobright's icon opens its helper on any page; that counts as you asking for it on this site.
    if (chrome.action && chrome.action.onClicked) chrome.action.onClicked.addListener((tab) => markUserOpened(tab && tab.id, tab && tab.url));
    if (chrome.tabs && chrome.tabs.onRemoved) chrome.tabs.onRemoved.addListener((tabId) => forgetUserOpened(tabId));
    // Another site in the same tab: Jobright is no longer "opened by you" there.
    if (chrome.tabs && chrome.tabs.onUpdated) chrome.tabs.onUpdated.addListener((tabId, info) => {
      if (!info || !info.url) return;
      loadUserOpened().then(() => { const site = _userOpened.get(tabId); if (site && site !== siteOf(info.url)) forgetUserOpened(tabId); });
    });
  } catch (_) {}

  /* Jobright's "tailor your resume" / "cover letter" tab: jobright.ai/jobs/info/<id>
     ?plugin_tailor=1 (or plugin_cover_letter=1), opened beside the application
     by its worker's openTailorTab. You asked for no Jobright tab to appear on its
     own. It opens only when you pressed Tailor / Generate yourself (the page tells
     us, see UA_TAILOR_INTENT), or when you turned on tailoring for queue runs —
     and then in the background. Refused, Jobright's own catch reports "not
     opened" and its autofill carries on with your saved CV. */
  const TAILOR_TAB_RE = /^https:\/\/([a-z0-9-]+\.)*(jobright\.ai|jobright-internal\.com)\/jobs\/info\/[^?#]+\?[^#]*\bplugin_(tailor|cover_letter)=1/i;
  let _tailorIntentAt = 0;
  try {
    chrome.runtime.onMessage.addListener((msg, sender) => {
      if (msg && msg.type === 'UA_TAILOR_INTENT' && sender && sender.tab) _tailorIntentAt = Date.now();
    });
  } catch (_) {}
  /* Tailor tabs a queue run let Jobright open, one per job. Nothing closed them,
     so a long run left a row of "Senior …" Jobright tabs. At most one now: the
     previous job's closes when the next opens, and when the queue moves on.
     Tabs you opened by pressing Tailor yourself are never in this set. */
  const _runTailorTabs = new Set();
  // Oldest first (a Set keeps insertion order); `keep` newest stay open.
  function closeRunTailorTabs(keep = 0) {
    const ids = [..._runTailorTabs];
    for (const id of ids.slice(0, Math.max(0, ids.length - keep))) {
      _runTailorTabs.delete(id);
      try { chrome.tabs.remove(id, () => void chrome.runtime.lastError); } catch (_) {}
    }
  }
  try { chrome.tabs.onRemoved.addListener((id) => _runTailorTabs.delete(id)); } catch (_) {}
  async function tailorTabAllowed() {
    if (Date.now() - _tailorIntentAt < 15000) return 'yes';
    try {
      const d = await new Promise((r) => chrome.storage.local.get('ua_queue_tailor', (v) => { void chrome.runtime.lastError; r(v || {}); }));
      if (_runOn && d.ua_queue_tailor === true) return 'background';
    } catch (_) {}
    return 'no';
  }

  try {
    const rawCreate = chrome.tabs.create.bind(chrome.tabs);
    chrome.tabs.create = function (props, done) {
      if (props && typeof props === 'object' && props[OWN] !== true && typeof props.url === 'string' && TAILOR_TAB_RE.test(props.url)) {
        const decided = tailorTabAllowed().then(async (how) => {
          if (how === 'no') {
            console.log('[UA] Jobright tailor tab not opened (you did not ask for it):', props.url);
            throw new Error('Jobright tailor tab blocked: not requested');
          }
          const p = Object.assign({}, props, how === 'background' ? { active: false } : {});
          // A run's tailor tabs are its own to tidy: one per job running at once, so the
          // single-tab queue keeps 1 and the side-panel queue one per parallel tab.
          if (how === 'background') {
            const managerRun = await new Promise((r) => { try { chrome.storage.local.get(K.ACTIVE, (d) => { void chrome.runtime.lastError; r(!!(d && d[K.ACTIVE] === true)); }); } catch (_) { r(false); } });
            closeRunTailorTabs(managerRun ? (await concurrency()) - 1 : 0);
          }
          return new Promise((res, rej) => rawCreate(p, (t) => {
            if (chrome.runtime.lastError) return rej(new Error(chrome.runtime.lastError.message));
            if (how === 'background' && t && typeof t.id === 'number') _runTailorTabs.add(t.id);
            res(t);
          }));
        });
        if (done === undefined) return decided;
        decided.then((t) => done(t), () => done(undefined));
        return undefined;
      }
      let p = props, ours = false;
      if (p && typeof p === 'object') {
        const allowed = p[ALLOW_FRONT] === true;
        ours = p[OWN] === true;
        if (ALLOW_FRONT in p || OWN in p) { p = Object.assign({}, p); delete p[ALLOW_FRONT]; delete p[OWN]; }
        if (_runOn && !allowed && p.active !== false) p = Object.assign({}, p, { active: false });
      }
      // Someone else (Jobright) opening an employer's page during a run.
      const watch = _runOn && !ours && p && typeof p.url === 'string' && /^https?:/i.test(p.url) && !JOBRIGHT_URL_RE.test(p.url);
      if (!watch) return done === undefined ? rawCreate(p) : rawCreate(p, done);
      const after = (t) => { if (t && typeof t.id === 'number') adoptJobrightChild(t).catch(() => {}); };
      if (done === undefined) return rawCreate(p).then((t) => { after(t); return t; });
      return rawCreate(p, (t) => { after(t); done(t); });
    };
    const rawUpdate = chrome.tabs.update.bind(chrome.tabs);
    chrome.tabs.update = function (a, b, c) {
      // update(props, cb) or update(tabId, props, cb)
      const idForm = typeof a === 'number';
      let props = idForm ? b : a;
      if (_runOn && props && typeof props === 'object' && (props.active === true || props.highlighted === true || props.selected === true)) {
        props = Object.assign({}, props);
        delete props.active; delete props.highlighted; delete props.selected;
      }
      if (idForm) return c === undefined ? rawUpdate(a, props) : rawUpdate(a, props, c);
      return b === undefined ? rawUpdate(props) : rawUpdate(props, b);
    };
    if (chrome.windows && chrome.windows.update) {
      const rawWinUpdate = chrome.windows.update.bind(chrome.windows);
      chrome.windows.update = function (id, props, cb) {
        let p = props;
        if (_runOn && p && (p.focused === true || p.drawAttention === true)) { p = Object.assign({}, p); delete p.focused; delete p.drawAttention; }
        return cb === undefined ? rawWinUpdate(id, p) : rawWinUpdate(id, p, cb);
      };
    }
  } catch (_) {}

  /* ── ONE WINDOW PER RUN ─────────────────────────────────────────────────────
     "Stop switching the tab into a different window." chrome.tabs.create with
     no windowId puts the tab in whichever window you are using AT THAT MOMENT,
     so job tabs followed you from window to window. A run now records its
     window when it starts, and every tab it opens goes there — in the
     background. If that window has been closed, the run gets a window of its
     own, opened unfocused, rather than borrowing yours. */
  const cb = (fn) => new Promise((res) => { try { fn((v) => { void chrome.runtime.lastError; res(v); }); } catch (_) { res(null); } });
  async function runWindow() {
    const id = await get(K.WIN);
    if (typeof id !== 'number') return null;
    const w = await cb((done) => chrome.windows.get(id, {}, done));
    return w && w.type === 'normal' ? id : null;
  }
  async function rememberRunWindow(windowId) {
    if (typeof windowId === 'number') { await set({ [K.WIN]: windowId }); return; }
    const w = await cb((done) => chrome.windows.getLastFocused({ windowTypes: ['normal'] }, done));
    await set({ [K.WIN]: w && typeof w.id === 'number' ? w.id : null });
  }
  // Open a job tab in the run's window, never in front unless asked.
  async function openRunTab(url, opts) {
    const o = opts || {};
    const win = typeof o.windowId === 'number' ? o.windowId : await runWindow();
    if (win != null) {
      const t = await cb((done) => chrome.tabs.create({ url, active: !!o.active, [OWN]: true, windowId: win, ...(o.index != null ? { index: o.index } : {}) }, done));
      if (t) return t;
    }
    const w = await cb((done) => chrome.windows.create({ url, focused: false }, done));
    if (w && typeof w.id === 'number') await set({ [K.WIN]: w.id });
    return (w && w.tabs && w.tabs[0]) || null;
  }
  const ALARM = 'ua_mgr_watchdog';
  // At most this many CAPTCHA'd tabs are left open waiting for you at once. Past
  // that the oldest is given up on, so a challenge-heavy CSV cannot bury you in
  // parked tabs.
  const MAX_PARKED = 3;
  /* A job tab reports a heartbeat every 5s, so this is three missed beats. The
     beat had to be made twice as fast to support a window this tight: at the old
     10s interval, 15s of silence was 1.5 beats and a single delayed one would
     have looked like a dead tab. */
  const HEARTBEAT_DEAD_MS = 15 * 1000;
  /* A page that is LOADING has no content script, so it cannot beat — a reload,
     a redirect or a slow ATS page would otherwise look exactly like a crashed
     tab and get killed mid-run. This is how long a tab may take to come back
     after a navigation before we stop giving it the benefit of the doubt. */
  const NAV_GRACE_MS = 45 * 1000;
  /* Mirrors the job tab's own cap extension (jobTimeoutExtension in
     ua-enhancement.js): a tab that is busy, or progressed within this window, is
     still working, and may run up to the hard ceiling. */
  const JOB_RECENT_PROGRESS_MS = 30 * 1000;
  const JOB_HARD_CEIL_MS = 5 * 60 * 1000;
  const LOG_CAP = 200;
  const DEFAULTS = {
    skipApplied: true,
    tailor: false,
    jobTimeoutMs: 3 * 60 * 1000,   // hard cap per job — the backstop, not the usual exit
    stallMs: 15 * 1000,            // no progress for this long → skip the job and move on
    humanGraceMs: 60 * 1000,       // how long a CAPTCHA'd job waits for you before it is dropped
    interJobDelayMs: 800,          // breathing room between tab opens
  };

  /* ─────────────────────────── storage helpers ─────────────────────────── */
  const get = (k) => new Promise((res) => {
    try { chrome.storage.local.get(k, (d) => { void chrome.runtime.lastError; res(d ? d[k] : undefined); }); }
    catch (_) { res(undefined); }
  });
  const set = (obj) => new Promise((res) => {
    try { chrome.storage.local.set(obj, () => { void chrome.runtime.lastError; res(); }); }
    catch (_) { res(); }
  });

  /* Every queue mutation goes through one serialized read-modify-write chain.
     Job tabs, the panel and the watchdog all write `ua_q` concurrently; without
     this, a slower writer holding a stale array silently reverted a sibling
     tab's result (the "job finished but went back to pending" bug). */
  let _chain = Promise.resolve();
  function withQueue(fn) {
    const next = _chain.then(async () => {
      const q = (await get(K.Q)) || [];
      const out = await fn(q);
      await set({ [K.Q]: q });
      return out;
    }).catch((e) => { log('queue error: ' + (e && e.message), 'err'); });
    _chain = next.catch(() => {});
    return next;
  }

  // v17.93 — one page's changes (queueDiff), applied to the stored queue in place.
  function applyQueueDiff(q, d) {
    const gone = new Set(d.gone || []);
    for (let i = q.length - 1; i >= 0; i--) if (gone.has(q[i].id)) q.splice(i, 1);
    for (const j of q) if (d.set && Object.prototype.hasOwnProperty.call(d.set, j.id)) Object.assign(j, d.set[j.id]);
    for (const j of d.add || []) if (j && j.id && !q.some((x) => x.id === j.id)) q.push(j);
    if (Array.isArray(d.order)) {
      const at = new Map(d.order.map((id, i) => [id, i]));
      q.sort((a, b) => (at.has(a.id) ? at.get(a.id) : 1e9) - (at.has(b.id) ? at.get(b.id) : 1e9));
    }
  }

  async function log(msg, cls) {
    try {
      const line = JSON.stringify({ t: Date.now(), m: String(msg), c: cls || '' });
      const buf = (await get(K.LOG)) || [];
      buf.push(line);
      while (buf.length > LOG_CAP) buf.shift();
      await set({ [K.LOG]: buf });
    } catch (_) {}
  }

  /* ─────────────────────────── tab-map helpers ─────────────────────────── */
  async function tabMap() { return (await get(K.TABS)) || {}; }
  async function setTabMap(m) { await set({ [K.TABS]: m }); }
  async function jobIdForTab(tabId) {
    const m = await tabMap();
    for (const id of Object.keys(m)) if (m[id] === tabId) return id;
    return null;
  }
  async function untrack(jobId) {
    const m = await tabMap();
    if (!(jobId in m)) return undefined;
    const tabId = m[jobId];
    delete m[jobId];
    await setTabMap(m);
    return tabId;
  }
  function closeTab(tabId) {
    if (tabId == null) return;
    try { chrome.tabs.remove(tabId, () => void chrome.runtime.lastError); } catch (_) {}
  }
  async function closeJobTab(jobId) { closeTab(await untrack(jobId)); }

  /* Drop map entries whose tab no longer exists (browser restart, crash, user
     closed everything). Returns the live map. */
  // jobId → the tab's last seen loading state. Only ever read as a hint.
  const _tabStatus = Object.create(null);

  async function reconcileTabs() {
    const m = await tabMap();
    const ids = Object.keys(m);
    if (!ids.length) return m;
    const live = {};
    await Promise.all(ids.map((jobId) => new Promise((res) => {
      try {
        chrome.tabs.get(m[jobId], (tab) => {
          if (!chrome.runtime.lastError && tab) {
            live[jobId] = m[jobId];
            // Kept so the watchdog can tell a tab that is genuinely mid-navigation
            // from one that is stuck on the old document — see below.
            _tabStatus[jobId] = tab.status || '';
          }
          res();
        });
      } catch (_) { res(); }
    })));
    if (Object.keys(live).length !== ids.length) await setTabMap(live);
    return live;
  }

  /* ─────────────────────────── settings ─────────────────────────── */
  async function settings() {
    const s = (await get(K.SETTINGS)) || {};
    return {
      skipApplied: typeof s.skipApplied === 'boolean' ? s.skipApplied : DEFAULTS.skipApplied,
      tailor: typeof s.tailor === 'boolean' ? s.tailor : DEFAULTS.tailor,
      jobTimeoutMs: Math.max(60000, Number(s.jobTimeoutMs) || DEFAULTS.jobTimeoutMs),
      stallMs: Math.max(5000, Number(s.stallMs) || DEFAULTS.stallMs),
      humanGraceMs: Math.max(15000, Number(s.humanGraceMs) || DEFAULTS.humanGraceMs),
      interJobDelayMs: Math.max(0, Number(s.interJobDelayMs) ?? DEFAULTS.interJobDelayMs),
      // Lives in its own key (the slot filler reads it directly on every pass, so
      // a change takes effect on the next job rather than the next run), but it is
      // reported here so the panel can show the value actually in force.
      concurrency: Math.min(12, Math.max(1, parseInt(await get(K.CONC), 10) || 3)),
    };
  }
  /* Parallel job tabs. A 544-job CSV at 3 at a time is 181 sequential rounds; at
     12 it is 46. Chrome handles a dozen background tabs comfortably — each job
     tab is a form, not a video — and the ceiling that actually bites first is
     usually the site's own rate limiting, which is per-site and therefore
     unaffected by running DIFFERENT employers side by side.

     Raised to 12 rather than removed: past that, the tabs compete for the same
     CPU and every individual application gets slower, which costs more than the
     extra parallelism buys. */
  async function concurrency() {
    const n = parseInt(await get(K.CONC), 10);
    return Math.min(12, Math.max(1, isNaN(n) ? 3 : n));
  }

  /* Only ever navigate to real web pages. A CSV can contain anything, and this
     runs with extension privileges — `javascript:`, `data:` and `file:` rows
     must never reach chrome.tabs.create. */
  function isSafeUrl(u) {
    try { const p = new URL(String(u)).protocol; return p === 'http:' || p === 'https:'; }
    catch (_) { return false; }
  }

  /* ─────────────────────────── assignment ─────────────────────────── */
  /* Push the job assignment into a tab. The content script may not be ready the
     instant the tab is created, and the page redirects (Jobright → ATS → apply
     form), so we retry and also re-send on every completed navigation. The
     content script can additionally PULL its assignment (UA_MGR_WHOAMI), which
     covers the case where every push landed before it booted. */
  /* Reach the frames the manifest cannot. The content script is declared
     all_frames:false (running the full module in every ad frame of every page
     would be wasteful), but several ATS — Greenhouse embeds, iCIMS,
     SuccessFactors, Taleo, BrassRing — put the actual application form in a
     CROSS-ORIGIN iframe that the top document cannot see into. For a job tab, and
     only a job tab, inject the script into every frame; it runs a fill-only path
     there and is idempotent in the top frame. */
  function injectAllFrames(tabId) {
    try {
      if (!chrome.scripting || !chrome.scripting.executeScript) return;
      chrome.scripting.executeScript(
        { target: { tabId, allFrames: true }, files: ['ua-enhancement.js'] },
        () => void chrome.runtime.lastError,   // frames we may not touch just fail
      );
    } catch (_) {}
  }

  function assign(tabId, job, cfg) {
    const payload = {
      type: 'UA_ASSIGN_JOB',
      job: { id: job.id, url: job.url, title: job.title, jobBoard: job.jobBoard, startedAt: job.startedAt },
      settings: cfg,
    };
    let tries = 0;
    const send = () => {
      tries++;
      try {
        chrome.tabs.sendMessage(tabId, payload, { frameId: 0 }, () => {
          const err = chrome.runtime.lastError;   // no receiver yet → still booting
          if (err && tries < 10) setTimeout(send, 1200);
        });
      } catch (_) { if (tries < 10) setTimeout(send, 1200); }
    };
    setTimeout(send, 900);
  }

  /* ─────────────────────────── the engine ─────────────────────────── */
  let _filling = false, _refill = false;
  /* ── IS THE POSTING STILL THERE? ONE PLAIN REQUEST BEFORE ITS TAB OPENS ─────
     Ported from AIHawk's liveness check (feder-cr/Jobs_Applier_AI_Agent,
     src/aihawk/liveness.py, MIT). It measured that about one listed posting in six
     had closed since it was published, and that on these sites one request tells it
     in under a second, by the site's own sign (each measured there on real closed
     and open postings):
       Lever       the posting answers 404
       Ashby       404 with the board's own page, titled "Jobs"
       Greenhouse  a redirect to the board with error=true; else the board's public
                   API answers 404 for the job
       Workable    a redirect to apply.workable.com/oops
       BambooHR    the job's own JSON (/careers/<id>/detail) answers 404, or
                   redirects to bamboohr.com or to the list of jobs
       Paylocity   a redirect to /Recruiting/Jobs/JobNotFound
       Workday     the JSON the page reads (/wday/cxs/…) answers 403, error S22
     Only a clear "closed" skips a job. A site that blocks the request, a captcha, a
     429, a timeout, any error, or any other site: unclear, and the job is opened as
     before. No cookies are sent. Off with settings.livenessCheck = false. */
  const LIVE = { OPEN: 'open', CLOSED: 'closed', UNCLEAR: 'unclear' };
  const LIVE_TIMEOUT_MS = 8000;
  const GREENHOUSE_BOARDS = ['boards.greenhouse.io', 'job-boards.greenhouse.io'];
  const liveTitle = (t) => { const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(t || ''); return m ? m[1].trim() : ''; };
  function workdayJobApi(url) {
    try {
      const u = new URL(url);
      const host = u.hostname.toLowerCase();
      if (!host.endsWith('.myworkdayjobs.com')) return '';
      const m = /^\/(?:[a-z]{2}-[A-Z]{2}\/)?([^/]+)\/job\/(.+)$/.exec(u.pathname.replace(/\/(?:apply|applyManually)\/?$/, ''));
      return m ? `https://${host}/wday/cxs/${host.split('.')[0]}/${m[1]}/job/${m[2]}` : '';
    } catch (_) { return ''; }
  }
  function bamboohrJobApi(url) {
    try {
      const u = new URL(url);
      const host = u.hostname.toLowerCase();
      const m = /^\/careers\/(\d+)/.exec(u.pathname);
      if (!m || host === 'www.bamboohr.com' || !host.endsWith('.bamboohr.com')) return '';
      return `https://${host}/careers/${m[1]}/detail`;
    } catch (_) { return ''; }
  }
  function greenhouseJobApi(url) {
    try {
      const u = new URL(url);
      const m = /^\/([^/]+)\/jobs\/(\d+)/.exec(u.pathname);
      if (!m || !GREENHOUSE_BOARDS.includes(u.hostname.toLowerCase())) return '';
      return `https://boards-api.greenhouse.io/v1/boards/${m[1]}/jobs/${m[2]}`;
    } catch (_) { return ''; }
  }
  function liveVendor(host) {
    host = String(host || '').toLowerCase();
    const on = (d) => host === d || host.endsWith('.' + d);
    if (on('lever.co')) return 'lever';
    if (on('ashbyhq.com')) return 'ashby';
    if (on('greenhouse.io')) return 'greenhouse';
    if (host === 'apply.workable.com') return 'workable';
    if (on('bamboohr.com')) return 'bamboohr';
    if (on('paylocity.com')) return 'paylocity';
    if (on('myworkdayjobs.com')) return 'workday';
    return '';
  }
  /* What one answer says: closed only on the site's own clear sign. */
  function liveClassify(check, status, finalUrl, text) {
    const final = String(finalUrl || '').split('#')[0];
    let path = '', host = '';
    try { const u = new URL(final); path = u.pathname.replace(/\/+$/, ''); host = u.hostname; } catch (_) {}
    text = String(text || '');
    switch (check) {
      case 'lever': return status === 404 ? LIVE.CLOSED : status === 200 ? LIVE.OPEN : LIVE.UNCLEAR;
      case 'ashby':
        if (status === 404) return liveTitle(text) === 'Jobs' ? LIVE.CLOSED : LIVE.UNCLEAR;
        return status === 200 ? LIVE.OPEN : LIVE.UNCLEAR;
      case 'greenhouse':
        if (/[?&]error=true\b/.test(final)) return LIVE.CLOSED;
        // A page still holding its template's placeholder was not drawn for a real job: the API is asked.
        return status === 200 && !text.includes('page_title') ? LIVE.OPEN : LIVE.UNCLEAR;
      case 'greenhouse_api': return status === 404 ? LIVE.CLOSED : status === 200 ? LIVE.OPEN : LIVE.UNCLEAR;
      case 'workable':
        if (host === 'apply.workable.com' && path === '/oops') return LIVE.CLOSED;
        return status === 200 ? LIVE.OPEN : LIVE.UNCLEAR;
      case 'bamboohr':
        if (status === 404 || host === 'www.bamboohr.com' || path === '/careers') return LIVE.CLOSED;
        return status === 200 && text.includes('"jobOpening"') ? LIVE.OPEN : LIVE.UNCLEAR;
      case 'paylocity':
        if (/\/recruiting\/jobs\/jobnotfound/i.test(final)) return LIVE.CLOSED;
        return status === 200 ? LIVE.OPEN : LIVE.UNCLEAR;
      case 'workday': {
        if (status === 200 && text.includes('jobPostingInfo')) return LIVE.OPEN;
        let code = '';
        try { const b = JSON.parse(text); code = b && typeof b === 'object' ? String(b.errorCode || '') : ''; } catch (_) {}
        return status === 403 && code === 'S22' ? LIVE.CLOSED : LIVE.UNCLEAR;
      }
      default: return LIVE.UNCLEAR;
    }
  }
  function livePlan(url) {
    let u;
    try { u = new URL(url); } catch (_) { return null; }
    if (!/^https?:$/.test(u.protocol)) return null;
    const vendor = liveVendor(u.hostname);
    if (vendor === 'workday') { const api = workdayJobApi(url); return api ? ['workday', api] : null; }
    if (vendor === 'bamboohr') { const api = bamboohrJobApi(url); return api ? ['bamboohr', api] : null; }
    if (['lever', 'ashby', 'greenhouse', 'workable', 'paylocity'].includes(vendor)) return [vendor, url];
    return null;
  }
  const LIVE_WHY = {
    lever: 'Lever answers 404 for it', ashby: 'Ashby answers 404 with the board page', greenhouse: 'Greenhouse sends it back to the board ("error=true")',
    greenhouse_api: 'Greenhouse\'s jobs API answers 404 for it', workable: 'Workable sends it to its "oops" page', bamboohr: 'BambooHR has no such job any more',
    paylocity: 'Paylocity answers "Job Not Found"', workday: 'Workday answers "no longer available" (S22)',
  };
  async function liveAsk(check, target, signal, fetchFn) {
    const r = await fetchFn(target, { credentials: 'omit', redirect: 'follow', cache: 'no-store', signal,
      headers: { Accept: 'text/html,application/json;q=0.9,*/*;q=0.5' } });
    let text = '';
    try { text = (await r.text()).slice(0, 20000); } catch (_) {}
    return liveClassify(check, r.status, r.url || target, text);
  }
  /* { state, why }. Never throws, never takes longer than LIVE_TIMEOUT_MS. */
  async function postingCheck(url, fetchFn) {
    const plan = livePlan(url);
    if (!plan) return { state: LIVE.UNCLEAR, why: '' };
    fetchFn = fetchFn || ((a, b) => fetch(a, b));
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = setTimeout(() => { try { ctl && ctl.abort(); } catch (_) {} }, LIVE_TIMEOUT_MS);
    try {
      const work = (async () => {
        let [check, target] = plan;
        let state = await liveAsk(check, target, ctl && ctl.signal, fetchFn);
        if (check === 'greenhouse' && state === LIVE.UNCLEAR) {
          const api = greenhouseJobApi(url);
          if (api) { check = 'greenhouse_api'; state = await liveAsk(check, api, ctl && ctl.signal, fetchFn); }
        }
        return { state, why: state === LIVE.CLOSED ? LIVE_WHY[check] || '' : '' };
      })();
      const late = new Promise((r) => setTimeout(() => r({ state: LIVE.UNCLEAR, why: 'timeout' }), LIVE_TIMEOUT_MS + 200));
      return await Promise.race([work, late]);
    } catch (_) {
      return { state: LIVE.UNCLEAR, why: '' };
    } finally { clearTimeout(timer); }
  }
  self.__uaPostingCheck = postingCheck;
  // The single-tab runner (a content script) asks here: a page cannot read other sites.
  try {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || msg.type !== 'UA_POSTING_CHECK') return false;
      (async () => {
        const cfg = await settings().catch(() => ({}));
        if (cfg && cfg.livenessCheck === false) return sendResponse({ state: LIVE.UNCLEAR, why: 'off' });
        sendResponse(await postingCheck(String(msg.url || '')));
      })().catch(() => { try { sendResponse({ state: LIVE.UNCLEAR }); } catch (_) {} });
      return true;
    });
  } catch (_) {}
  self.__uaLiveClassify = liveClassify;
  self.__uaLivePlan = livePlan;

  async function fillSlots() {
    // Calls that arrive while a fill is in flight are not dropped — they're
    // coalesced into one more pass afterwards. Dropping them left slots empty
    // until the next watchdog tick whenever two jobs finished at once.
    if (_filling) { _refill = true; return; }
    _filling = true;
    try {
      if ((await get(K.ACTIVE)) !== true) return;
      if ((await get(K.PAUSED)) === true) return;
      const [cfg, conc, map] = [await settings(), await concurrency(), await reconcileTabs()];

      let toOpen = (await withQueue((q) => {
        // Jobs parked on a CAPTCHA are deliberately excluded: they are waiting on
        // a person, not using the browser, so they must not cost a slot.
        const running = q.filter((j) => j.status === 'applying' && map[j.id] != null && !j.needsHuman).length;
        // An `applying` job with no tab is an orphan (crash / closed tab) — recycle it.
        for (const j of q) if (j.status === 'applying' && map[j.id] == null) { j.status = 'pending'; j.startedAt = null; }
        const slots = conc - running;
        const picked = [];
        if (slots <= 0) return picked;
        for (const j of q) {
          if (picked.length >= slots) break;
          if (j.status !== 'pending') continue;
          if (!isSafeUrl(j.url)) { j.status = 'skipped'; j.error = 'Unsupported URL scheme'; j.completedAt = Date.now(); continue; }
          j.status = 'applying'; j.startedAt = Date.now(); j.error = null; j.navErrors = 0;
          picked.push({ id: j.id, url: j.url, title: j.title, jobBoard: j.jobBoard, startedAt: j.startedAt });
        }
        return picked;
      })) || [];   // withQueue returns undefined if its callback threw

      /* Closed postings are skipped before a tab is opened for them (see "IS THE
         POSTING STILL THERE?"). All of this batch is asked at once, 8s at most. */
      if (toOpen.length && cfg.livenessCheck !== false) {
        const verdicts = await Promise.all(toOpen.map((j) => postingCheck(j.url).catch(() => ({ state: LIVE.UNCLEAR }))));
        const closed = new Map();
        toOpen.forEach((j, i) => { if (verdicts[i] && verdicts[i].state === LIVE.CLOSED) closed.set(j.id, verdicts[i].why); });
        if (closed.size) {
          await withQueue((q) => {
            for (const j of q) {
              if (!closed.has(j.id) || j.status !== 'applying') continue;
              j.status = 'skipped';
              j.error = 'Posting closed — ' + (closed.get(j.id) || 'the site says so') + ' (checked before opening, no tab used)';
              j.completedAt = Date.now();
            }
          });
          for (const [id, why] of closed) { const j = toOpen.find((x) => x.id === id); await log('⏭ Closed posting skipped: ' + ((j && (j.title || j.url)) || id) + ' — ' + why, 'warn'); }
          toOpen = toOpen.filter((j) => !closed.has(j.id));
          _refill = true;   // the freed slots go to the next jobs at once
        }
      }

      for (const job of toOpen) {
        const tab = await new Promise((res) => {
          // In the run's own window, in the background — see openRunTab.
          openRunTab(job.url).then(res, () => res(null));
        });
        if (tab && tab.id != null) {
          const m = await tabMap();
          m[job.id] = tab.id;
          await setTabMap(m);
          assign(tab.id, job, cfg);
          injectAllFrames(tab.id);
          log('▶ ' + (job.title || job.url), 'act');
        } else {
          await withQueue((q) => {
            const j = q.find((x) => x.id === job.id);
            if (j) { j.status = 'failed'; j.error = 'Could not open tab'; j.completedAt = Date.now(); }
          });
        }
        /* Breathing room between tab opens, but this loop is SERIAL: at a
           concurrency of 12 a flat 800ms each meant ten seconds of the run spent
           doing nothing but waiting to open tabs, every time the slots refilled.
           The point of the pause is not to burst-open against one site, so it
           shrinks as the batch grows and never costs more than ~1.2s in total. */
        if (cfg.interJobDelayMs && toOpen.length > 1) {
          const per = Math.max(60, Math.min(cfg.interJobDelayMs, Math.round(1200 / toOpen.length)));
          await new Promise((r) => setTimeout(r, per));
        } else if (cfg.interJobDelayMs) {
          await new Promise((r) => setTimeout(r, cfg.interJobDelayMs));
        }
      }

      await maybeFinish();
    } catch (e) {
      log('fillSlots error: ' + (e && e.message), 'err');
    } finally {
      _filling = false;
      if (_refill) { _refill = false; setTimeout(fillSlots, 0); }
    }
  }

  async function maybeFinish() {
    if ((await get(K.ACTIVE)) !== true) return;
    const map = await tabMap();
    const q = (await get(K.Q)) || [];
    const busy = q.some((j) => j.status === 'pending' || (j.status === 'applying' && map[j.id] != null));
    if (busy) return;
    await finish();
  }

  async function finish() {
    const q = (await get(K.Q)) || [];
    const n = (st) => q.filter((j) => j.status === st).length;
    const pending = n('pending');
    /* Refuse to end a run that still has work. Ending here with jobs left is the
       "automation disappeared" symptom — better to say so and pick them up than
       to stop quietly. */
    if (pending > 0) {
      log(`Not finishing — ${pending} job${pending === 1 ? '' : 's'} still pending; restarting the queue`, 'err');
      await fillSlots();
      return;
    }
    await set({ [K.ACTIVE]: false, [K.PAUSED]: false, [K.ADVANCE]: null });
    try { chrome.alarms.clear(ALARM); } catch (_) {}
    const done = n('done'), failed = n('failed') + n('timeout'), skipped = n('skipped');
    await log(`Queue complete — ${done} applied, ${failed} failed, ${skipped} skipped (${q.length} in the list)`, 'ok');
    notify('Jobright queue complete', `${done} applied · ${failed} failed · ${skipped} skipped`);
  }

  function notify(title, message) {
    try {
      chrome.notifications && chrome.notifications.create({
        type: 'basic', iconUrl: chrome.runtime.getURL('icon128.plasmo.3c1ed2d2.png'), title, message,
      }, () => void chrome.runtime.lastError);
    } catch (_) {}
  }

  /* A job reported a terminal status (message from the content script, or the
     legacy ua_mgr_advance storage write). Idempotent: replays are ignored. */
  const _seen = new Map();   // jobId → last ts handled
  async function onResult(res) {
    if (!res || !res.id || !res.status) return;
    const ts = res.ts || Date.now();
    if (_seen.get(res.id) === ts) return;
    _seen.set(res.id, ts);
    if (_seen.size > 500) _seen.clear();

    let label = res.id;
    await withQueue((q) => {
      const j = q.find((x) => x.id === res.id);
      if (!j) return;
      label = j.title || j.url;
      // Never downgrade a job that already reached a terminal state.
      if (j.status !== 'applying') return;
      j.status = res.status;
      j.error = res.error || null;
      j.completedAt = Date.now();
      j.duration = j.completedAt - (j.startedAt || j.completedAt);
    });
    const icon = res.status === 'done' ? '✔' : res.status === 'skipped' ? '↷' : '✖';
    log(`${icon} ${label} — ${res.status}${res.error ? ' (' + res.error + ')' : ''}`,
      res.status === 'done' ? 'ok' : res.status === 'skipped' ? '' : 'err');
    await closeJobTab(res.id);
    await set({ [K.ADVANCE]: { id: res.id, status: res.status, ts } });
    await fillSlots();
  }

  /* ─────────────────────────── commands ─────────────────────────── */
  async function start(sender) {
    const q = (await get(K.Q)) || [];
    if (!q.some((j) => j.status === 'pending' || j.status === 'applying')) {
      await log('No pending jobs — import a CSV first', 'err');
      return { ok: false, reason: 'empty' };
    }
    // The legacy in-page single-tab runner and this manager must never both drive.
    if (await get(K.OLD_RUNNER)) {
      await set({ [K.OLD_RUNNER]: false });
      await log('Stopped the in-page runner (manager takes over)');
    }
    // Close anything left over from a previous run before re-queuing.
    const map = await tabMap();
    for (const id of Object.keys(map)) closeTab(map[id]);
    await setTabMap({});
    let total = 0;
    await withQueue((jobs) => {
      for (const j of jobs) {
        if (j.status === 'applying') { j.status = 'pending'; j.startedAt = null; }
        delete j.needsHuman; delete j.beatAt; delete j.stage; delete j.pct; delete j.navAt; delete j.working;
      }
      total = jobs.filter((j) => j.status === 'pending').length;
    });
    _runOn = true;   // see the tab guard: from now on nothing in this worker takes the front
    await set({ [K.ACTIVE]: true, [K.PAUSED]: false, [K.ADVANCE]: null, [K.RUN]: { startedAt: Date.now(), total } });
    // The window you pressed Start in is the run's window from now on.
    await rememberRunWindow(sender && sender.tab ? sender.tab.windowId : null);
    const conc = await concurrency();
    await log(`Started — ${total} job${total === 1 ? '' : 's'}, up to ${conc} in parallel background tabs`, 'act');
    armWatchdog();
    await fillSlots();
    return { ok: true, total };
  }

  async function stop() {
    await set({ [K.ACTIVE]: false, [K.PAUSED]: false, [K.ADVANCE]: null });
    try { chrome.alarms.clear(ALARM); } catch (_) {}
    const map = await tabMap();
    for (const id of Object.keys(map)) closeTab(map[id]);
    await setTabMap({});
    await withQueue((q) => { for (const j of q) if (j.status === 'applying') { j.status = 'pending'; j.startedAt = null; } });
    await log('Stopped — job tabs closed, running jobs back to pending');
    return { ok: true };
  }

  async function pause() {
    await set({ [K.PAUSED]: true });
    await log('Paused — running jobs finish, no new tabs open');
    return { ok: true };
  }
  async function resume() {
    await set({ [K.PAUSED]: false });
    await log('Resumed', 'act');
    armWatchdog();
    await fillSlots();
    return { ok: true };
  }

  /* Add a URL to the queue from anywhere (context menu, on-page sidebar). */
  async function addUrl(url, meta) {
    if (!isSafeUrl(url)) return { ok: false, reason: 'bad-url' };
    const norm = normUrl(url);
    let added = false;
    await withQueue((q) => {
      if (q.some((j) => normUrl(j.url) === norm || jobIdentity(j.url) === jobIdentity(norm))) return;
      q.push(Object.assign({
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        url: norm,
        title: (meta && meta.title) || norm.replace(/^https?:\/\/(www\.)?/, '').slice(0, 60),
        status: 'pending', addedAt: Date.now(), jobBoard: (meta && meta.jobBoard) || '',
        companyName: (meta && meta.companyName) || '',
        error: null, startedAt: null, completedAt: null, duration: null,
      }));
      added = true;
    });
    if (added) await log('＋ queued ' + norm);
    return { ok: true, added };
  }
  /* Must stay byte-for-byte equivalent to the panel's and the content script's
     normalizers — otherwise the same posting queued from two places (a CSV row
     and a right-click "add this page", say) looks like two different jobs and
     gets applied to twice. Tracking params are the usual culprit. */
  function postingKey(u) {
    /* v17.81 — one Workday job under many links (AIHawk's key.sql, MIT): with or
       without the language or the city in the path, on any wdN shard, on
       myworkdaysite.com, and with /apply or /apply/applyManually after it. The
       company and the requisition id at the end ARE the job, so two links to it
       are one job: never queued twice, never applied to twice. Any other site: ''. */
    let x;
    try { x = new URL(String(u || '').trim()); } catch (_) { return ''; }
    const host = x.hostname.toLowerCase().replace(/^www\./, '');
    const path = x.pathname.replace(/\/+$/, '').replace(/\/apply(\/(applyManually|autofillWithResume|useMyLastApplication))?$/i, '').replace(/\/(applyManually|application)$/i, '');
    const req = /\/job\/(?:.*\/)?[^/]*_([^_/]+)$/i.exec(path);
    if (!req) return '';
    let m = /^([a-z0-9-]+)(?:\.wd\d+)?\.myworkdayjobs\.com$/.exec(host);
    if (m) return 'workday:' + m[1] + ':' + req[1].toLowerCase();
    if (/^wd\d+\.myworkdaysite\.com$/.test(host)) {
      const t = /\/recruiting\/([^/]+)\//i.exec(path);
      if (t) return 'workday:' + t[1].toLowerCase() + ':' + req[1].toLowerCase();
    }
    return '';
  }
  const jobIdentity = (u) => postingKey(u) || normUrl(u);

  function normUrl(u) {
    try {
      const x = new URL(String(u).trim());
      if (x.protocol !== 'http:' && x.protocol !== 'https:') return '';
      x.hash = '';
      for (const p of [...x.searchParams.keys()]) {
        if (/^(utm_[\w-]*|fbclid|gclid|msclkid|mc_cid|mc_eid|igshid|_ga|trk|trackingId)$/i.test(p)) x.searchParams.delete(p);
      }
      return x.href.replace(/\/$/, '');
    } catch (_) { return ''; }
  }

  /* ─────────────────────────── watchdog ─────────────────────────── */
  function armWatchdog() {
    try { chrome.alarms.create(ALARM, { periodInMinutes: 1 }); } catch (_) {}
  }

  async function watchdog() {
    if ((await get(K.ACTIVE)) !== true) { try { chrome.alarms.clear(ALARM); } catch (_) {} return; }
    const cfg = await settings();
    const map = await reconcileTabs();
    const stale = [];
    // Oldest-first, so when too many jobs are waiting on you it is the newest that
    // gets dropped rather than the one you are probably already looking at.
    const snapshot = (await get(K.Q)) || [];
    const parked = snapshot
      .filter((j) => j.status === 'applying' && j.needsHuman && j.needsHuman.since)
      .sort((a, b) => a.needsHuman.since - b.needsHuman.since)
      .map((j) => j.id);
    await withQueue((q) => {
      for (const j of q) {
        if (j.status !== 'applying') continue;
        if (map[j.id] == null) continue;              // orphan handling lives in fillSlots
        // Parked on a CAPTCHA: it costs no slot (see fillSlots), so the only
        // question is how long its tab stays open waiting for you.
        if (j.needsHuman && j.needsHuman.since) {
          const waited = Date.now() - j.needsHuman.since;
          const overParked = parked.indexOf(j.id) >= MAX_PARKED;   // oldest kept, newest dropped
          if (waited < cfg.humanGraceMs && !overParked) continue;
          j.status = 'failed';
          j.error = overParked
            ? `${j.needsHuman.provider || 'CAPTCHA'} — too many jobs waiting on you at once`
            : `${j.needsHuman.provider || 'CAPTCHA'} not solved within ${Math.round(cfg.humanGraceMs / 60000)} min`;
          j.completedAt = Date.now();
          delete j.needsHuman;
          stale.push({ id: j.id, label: j.title || j.url });
          continue;
        }
        // Heartbeat gone quiet → the tab or its content script is dead. Do not
        // wait out the full per-job cap for a job that cannot report at all.
        // Still coming back from a navigation (reload / redirect / next page):
        // give it room to boot rather than treating silence as death.
        const lastBeat = j.beatAt || j.startedAt || 0;
        const silent = lastBeat && Date.now() - lastBeat > HEARTBEAT_DEAD_MS;
        /* …but only while the navigation is plausibly still happening. A tab held
           by a "Leave site? Changes you made may not be saved." prompt never
           leaves the old document: it sits at status 'complete', silent, with
           navAt set, and used to be handed the full 45s grace on every single
           job. A tab that is settled AND silent is not loading anything. */
        if (j.navAt && Date.now() - j.navAt < NAV_GRACE_MS &&
            !(_tabStatus[j.id] === 'complete' && silent)) continue;
        if (silent && Date.now() - (j.startedAt || 0) > HEARTBEAT_DEAD_MS) {
          j.status = 'timeout';
          const silentFor = Math.round((Date.now() - lastBeat) / 1000);
          j.error = j.beatAt
            ? `Tab went silent for ${silentFor}s — dropped (was: ${j.stage || 'unknown'})`
            : `Tab never responded in ${silentFor}s — dropped`;
          j.completedAt = Date.now();
          stale.push({ id: j.id, label: j.title || j.url, why: 'unresponsive' });
          continue;
        }
        /* Past the per-job cap but the tab says it is still working and has beaten
           recently: the tab extends its own cap in that case, so do not kill it from
           here — up to the tab's hard ceiling plus a margin for it to report. */
        const ran = Date.now() - (j.startedAt || 0) - (j.jgWaitMs || 0);   // Job Genie's tailoring wait left out
        if (j.startedAt && ran > cfg.jobTimeoutMs &&
            j.working && j.beatAt && Date.now() - j.beatAt < 15000 &&
            ran < Math.max(cfg.jobTimeoutMs, JOB_HARD_CEIL_MS + 60000)) continue;
        if (j.startedAt && ran > cfg.jobTimeoutMs) {
          j.status = 'timeout';
          j.error = `Watchdog: no result in ${Math.round(cfg.jobTimeoutMs / 60000)} min`;
          j.completedAt = Date.now();
          stale.push({ id: j.id, label: j.title || j.url });
        }
      }
    });
    for (const s of stale) {
      log('⏱ ' + s.label + (s.why === 'unresponsive' ? ' — stopped responding, moving on' : ' — watchdog timeout'), 'err');
      await closeJobTab(s.id);
    }

    /* Stall supervisor. If the run is active with jobs still pending but nothing
       actually running, something went wrong between finishing one job and
       starting the next. That state used to be silent and permanent — the
       automation appeared to vanish while the queue still had work in it. */
    if ((await get(K.PAUSED)) !== true) {
      const liveMap = await reconcileTabs();
      const qNow = (await get(K.Q)) || [];
      const pending = qNow.filter((j) => j.status === 'pending').length;
      const running = qNow.filter((j) => j.status === 'applying' && liveMap[j.id] != null).length;
      if (pending > 0 && running === 0) {
        log(`Queue stalled with ${pending} job${pending === 1 ? '' : 's'} left and nothing running — restarting`, 'err');
        _filling = false;   // clear a guard left set by a crashed pass
        await fillSlots();
      }
    }
    // Close tabs belonging to jobs that are no longer running.
    const q = (await get(K.Q)) || [];
    for (const jobId of Object.keys(map)) {
      const j = q.find((x) => x.id === jobId);
      if (!j || j.status !== 'applying') await closeJobTab(jobId);
    }
    await fillSlots();
  }

  /* ───────────────────── the single-tab runner's lifeline ─────────────────────
     The Queue Manager's jobs are supervised from here because each one has a tab
     of its own that this worker opened. The older single-tab runner had nothing:
     it drives the whole queue from inside ONE page, so when that page stops
     running JavaScript there is, by definition, nothing left in it to notice.

     A native dialog does exactly that. Oracle Cloud's HCM pages raised "Leave
     site?" between steps and the run simply stopped — 685 jobs sitting behind a
     prompt, waiting for a human to click Leave. The page hooks shield that
     dialog now, but a shield is a race and this is the backstop that does not
     have to win one: the worker pings the runner tab, and a tab that cannot
     answer for long enough is replaced.

     Replaced, not reloaded. chrome.tabs.remove() is the one navigation a
     beforeunload handler cannot veto; reload and update both re-raise the very
     prompt we are stuck behind. The queue lives in chrome.storage, so a fresh
     tab on the same job resumes the run where it stopped. */
  const RUNNER_WATCH = 'ua_runner_watch';
  const RUNNER_SILENT_KEY = 'ua_runner_silent_since';
  // Three missed pings. Long enough that a slow ATS page mid-load is never
  // mistaken for a frozen one, short enough that you are not left staring at it.
  const RUNNER_FROZEN_MS = 45 * 1000;

  function pingTab(tabId) {
    return new Promise((res) => {
      let done = false;
      const finish = (ok) => { if (!done) { done = true; res(ok); } };
      // A frozen tab never calls back at all, so the timeout IS the answer.
      setTimeout(() => finish(false), 4000);
      try {
        chrome.tabs.sendMessage(tabId, { type: 'UA_RUNNER_PING' }, (r) => {
          void chrome.runtime.lastError;
          finish(!!(r && r.alive));
        });
      } catch (_) { finish(false); }
    });
  }

  async function runnerWatchdog() {
    // Only the legacy in-page runner needs this; manager jobs have their own.
    if ((await get(K.OLD_RUNNER)) !== true || (await get(K.ACTIVE)) === true) {
      await set({ [RUNNER_SILENT_KEY]: 0 });
      try { chrome.alarms.clear(RUNNER_WATCH); } catch (_) {}
      return;
    }
    const tabId = await get('ua_runner_tab');
    if (typeof tabId !== 'number') { await set({ [RUNNER_SILENT_KEY]: 0 }); return; }

    if (await pingTab(tabId)) { await set({ [RUNNER_SILENT_KEY]: 0 }); return; }

    /* A tab that no longer EXISTS needs no benefit of the doubt. Closing the
       runner tab — by hand, or through a crash — used to end a 600-job run
       silently: the queue stayed active, the marker still pointed at a dead tab
       id, and nothing anywhere opened another one. */
    const gone = await new Promise((res) => {
      try { chrome.tabs.get(tabId, (t) => res(!!chrome.runtime.lastError || !t)); }
      catch (_) { res(true); }
    });
    if (!gone) {
      const since = (await get(RUNNER_SILENT_KEY)) || 0;
      if (!since) { await set({ [RUNNER_SILENT_KEY]: Date.now() }); return; }
      if (Date.now() - since < RUNNER_FROZEN_MS) return;
    }

    // Unreachable long enough to be stuck rather than busy. Take the tab away
    // from whatever is holding it and put the run back on its feet.
    const q = (await get(K.Q)) || [];
    /* The job the runner was on — by id (ua_q_current), else the most recently
       started. "The first job marked applying" was the OLDEST leftover, so the
       replacement tab reopened an old job's page and the run continued there. */
    const curId = await get('ua_q_current');
    const applying = q.filter((j) => j.status === 'applying').sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    const current = (curId && applying.find((j) => j.id === curId)) || applying[0] || q.find((j) => j.status === 'pending');
    // Nothing left to resume: replacing the tab would only produce another tab
    // with no content script in it, which would look frozen in turn.
    if (!current || !current.url) { await set({ [RUNNER_SILENT_KEY]: 0 }); return; }
    await set({ [RUNNER_SILENT_KEY]: 0 });
    await set({ ua_runner_tab: null });
    await log(gone
      ? 'Runner tab was closed — reopening so the run continues'
      : 'Runner tab stopped responding — replacing it so the run continues', 'err');
    // Same window as the tab it replaces, in the background: a recovery must
    // never pull you out of your own tab, or into another window.
    const old = gone ? null : await cb((done) => chrome.tabs.get(tabId, done));
    try { chrome.tabs.remove(tabId, () => void chrome.runtime.lastError); } catch (_) {}
    const url = current.url;
    const t = await openRunTab(url, { active: false, windowId: old ? old.windowId : undefined });
    if (t && typeof t.id === 'number') await set({ ua_runner_tab: t.id });
  }

  // How long an in-place move to the next job may take to START before the
  // tab is swapped instead (see UA_NAV_NEXT).
  const NAV_IN_PLACE_MS = 3000;
  function armRunnerWatch() {
    try { chrome.alarms.create(RUNNER_WATCH, { periodInMinutes: 0.5 }); } catch (_) {}
  }
  // The run is started from a page, not from here, so watch the flag it sets.
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes[K.OLD_RUNNER]) return;
      if (changes[K.OLD_RUNNER].newValue === true) armRunnerWatch();
      else { try { chrome.alarms.clear(RUNNER_WATCH); } catch (_) {} }
    });
  } catch (_) {}

  /* ─────────────────────────── chrome wiring ─────────────────────────── */
  try {
    chrome.alarms.onAlarm.addListener((a) => {
      if (!a) return;
      if (a.name === ALARM) watchdog();
      else if (a.name === RUNNER_WATCH) runnerWatchdog();
    });
  } catch (_) {}

  // Re-assign on every completed navigation so the content script on the FINAL
  // apply page (after Jobright → ATS redirects) is the one that gets the job.
  try {
    chrome.tabs.onUpdated.addListener(async (tabId, info) => {
      if ((await get(K.ACTIVE)) !== true) return;

      /* The tab started navigating — a manual reload, a redirect, or the next
         page of a multi-step form. Its content script is being torn down and
         cannot send a heartbeat until the new document boots, so mark the job as
         navigating and restart its liveness clock. Without this, refreshing a
         job tab killed the job and closed the tab. */
      if (info.status === 'loading') {
        const navJobId = await jobIdForTab(tabId);
        if (navJobId) {
          await withQueue((q) => {
            const j = q.find((x) => x.id === navJobId);
            if (j && j.status === 'applying') { j.navAt = Date.now(); j.beatAt = Date.now(); }
          });
        }
        return;
      }
      if (info.status !== 'complete') return;
      const jobId = await jobIdForTab(tabId);
      if (!jobId) return;
      const q = (await get(K.Q)) || [];
      const job = q.find((j) => j.id === jobId);
      if (job && job.status === 'applying') {
        await withQueue((qq) => {
          const j = qq.find((x) => x.id === jobId);
          if (j) { j.navAt = Date.now(); j.beatAt = Date.now(); }   // the page is back
        });
        assign(tabId, job, await settings());
        injectAllFrames(tabId);   // a new document means new frames to reach
      }
    });
  } catch (_) {}

  /* A job tab that lands on Chrome's own error page — "This page isn't working,
     HTTP ERROR 406" from Workday — runs no content script, so nothing reports
     back and the job sat there until the 5-minute ceiling. Workday answers 406
     for a link with no job in it (the bare https://<co>.wd1.myworkdayjobs.com)
     and, now and then, as a one-off refusal. First time: reopen the job's own
     link. Second time: fail the job with the reason and move on. Redirect
     cancellations (ERR_ABORTED) and brief network drops are not page errors. */
  const HARD_NAV_ERR = /ERR_HTTP_RESPONSE_CODE_FAILURE|ERR_NAME_NOT_RESOLVED|ERR_TOO_MANY_REDIRECTS|ERR_BLOCKED_BY_RESPONSE|ERR_INVALID_RESPONSE|ERR_EMPTY_RESPONSE|ERR_SSL_PROTOCOL_ERROR|ERR_CERT_/;
  function navErrorReason(err, url) {
    let host = '', bare = false;
    try { const u = new URL(url); host = u.hostname; bare = u.pathname.replace(/\/+$/, '') === '' || /^\/[a-z]{2}-[A-Z]{2}\/?$/.test(u.pathname); } catch (_) {}
    if (/ERR_HTTP_RESPONSE_CODE_FAILURE/.test(err))
      return `${host || 'The site'} refused the page (HTTP error${/myworkday/i.test(host) ? ', usually 406' : ''})` +
        (bare ? ' — the link has no job in it, only the site address' : '');
    if (/ERR_NAME_NOT_RESOLVED/.test(err)) return `${host || 'The site'} does not exist (the link's address is wrong)`;
    if (/ERR_TOO_MANY_REDIRECTS/.test(err)) return `${host || 'The site'} redirects in a loop`;
    return `${host || 'The site'} could not be opened (${String(err).replace(/^net::/, '')})`;
  }
  try {
    if (chrome.webNavigation && chrome.webNavigation.onErrorOccurred) chrome.webNavigation.onErrorOccurred.addListener(async (d) => {
      if (!d || d.frameId !== 0 || !HARD_NAV_ERR.test(d.error || '')) return;
      if ((await get(K.ACTIVE)) !== true) return;
      const jobId = await jobIdForTab(d.tabId);
      if (!jobId) return;
      let job = null, tries = 0;
      await withQueue((q) => {
        const j = q.find((x) => x.id === jobId);
        if (!j || j.status !== 'applying') return;
        j.navErrors = (j.navErrors || 0) + 1;
        tries = j.navErrors; job = { ...j };
      });
      if (!job) return;
      if (tries === 1 && isSafeUrl(job.url)) {
        log(`↻ ${job.title || job.url} — ${navErrorReason(d.error, d.url)}; reopening the job link once`);
        try { chrome.tabs.update(d.tabId, { url: job.url }); } catch (_) {}
        return;
      }
      await onResult({ id: jobId, status: 'failed', error: navErrorReason(d.error, d.url), ts: Date.now() });
    });
  } catch (_) {}

  // A job tab the user closed by hand goes back to pending, and the slot refills.
  try {
    chrome.tabs.onRemoved.addListener(async (tabId) => {
      const jobId = await jobIdForTab(tabId);
      if (!jobId) return;
      await untrack(jobId);
      if ((await get(K.ACTIVE)) !== true) return;
      await withQueue((q) => {
        const j = q.find((x) => x.id === jobId);
        if (j && j.status === 'applying') { j.status = 'pending'; j.startedAt = null; }
      });
      await fillSlots();
    });
  } catch (_) {}

  // Legacy channel: older content-script builds report via ua_mgr_advance only.
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes[K.ADVANCE] && changes[K.ADVANCE].newValue) onResult(changes[K.ADVANCE].newValue);
      if (changes[K.CONC] && changes[K.CONC].newValue) fillSlots();
    });
  } catch (_) {}

  try {
    const _uaWkCache = new Map();
    function uaWkNorm(x) { return String(x || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim(); }
    function uaWkSlugs(job) {
      const out = [];
      const add = (v) => { v = String(v || '').toLowerCase().replace(/^-+|-+$/g, ''); if (v && /^[a-z0-9-]{2,60}$/.test(v) && !out.includes(v)) out.push(v); };
      const name = uaWkNorm(job && job.company && job.company.title);
      add(name.replace(/ /g, '-')); add(name.replace(/ /g, ''));
      add(name.replace(/\b(ltd|limited|inc|llc|gmbh|plc|sa|bv|ag|group)\b/g, '').trim().replace(/ +/g, '-'));
      try { add(new URL(job.company.website).hostname.replace(/^www\./, '').split('.')[0]); } catch (_) {}
      try { const m = /\/jobs-at-([a-z0-9-]+)/i.exec(job.company.url || ''); if (m) add(m[1]); } catch (_) {}
      return out.slice(0, 6);
    }
    async function uaResolveWorkable(id) {
      if (!/^[A-Za-z0-9]{8,40}$/.test(id)) return { url: '', why: 'bad id' };
      if (_uaWkCache.has(id)) return _uaWkCache.get(id);
      const get = async (u) => { const r = await fetch(u, { credentials: 'omit' }); if (!r.ok) throw new Error(r.status + ' ' + u); return r.json(); };
      let job;
      try { job = await get('https://jobs.workable.com/api/v1/jobs/' + id); } catch (e) { return { url: '', why: 'board lookup failed' }; }
      if (job && job.linkoutUrl && /^https:\/\//i.test(job.linkoutUrl)) { const r = { url: '', why: 'the job is applied for on the company site' }; _uaWkCache.set(id, r); return r; }
      const title = uaWkNorm(job && job.title);
      const city = uaWkNorm(job && job.location && job.location.city);
      let res = { url: '', why: 'company page not found' };
      for (const slug of uaWkSlugs(job)) {
        let acct;
        try { acct = await get('https://apply.workable.com/api/v1/widget/accounts/' + slug); } catch (_) { continue; }
        if (uaWkNorm(acct && acct.name) !== uaWkNorm(job.company && job.company.title)) continue;
        if (!(acct.jobs || []).length) { res = { url: '', why: 'the job is only on Workable\'s job board' }; continue; }
        const same = (acct.jobs || []).filter((j) => uaWkNorm(j.title) === title);
        const codes = [...new Set(same.map((j) => j.shortcode))];
        let pick = codes.length === 1 ? codes[0] : '';
        if (!pick && codes.length > 1 && city) {
          const byCity = [...new Set(same.filter((j) => uaWkNorm(j.city) === city).map((j) => j.shortcode))];
          if (byCity.length === 1) pick = byCity[0];
        }
        if (pick && /^[A-Z0-9]{6,16}$/i.test(pick)) { res = { url: 'https://apply.workable.com/j/' + pick + '/apply', why: '' }; break; }
        res = { url: '', why: codes.length ? 'several matching jobs' : 'job not on the company page' };
        break;
      }
      _uaWkCache.set(id, res);
      return res;
    }

    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || typeof msg !== 'object') return;

      /* v17.60 — a tab a run is driving asks not to be unloaded by Chrome while
         it fills a job (ua-keepalive.js), and gives that back when the run lets
         go of it. Only the asking tab, only this one setting. */
      if (msg.type === 'UA_KEEP_TAB') {
        if (!sender || sender.id !== chrome.runtime.id || !sender.tab || typeof sender.tab.id !== 'number' || sender.frameId) return;
        try {
          chrome.tabs.update(sender.tab.id, { autoDiscardable: !msg.on }, () => {
            void chrome.runtime.lastError;
            try { sendResponse({ ok: true }); } catch (_) {}
          });
        } catch (_) { try { sendResponse({ ok: false }); } catch (_) {} return; }
        return true;
      }

      /* v17.65 — the clock for a job tab whose site refuses ua-keepalive.js's
         worker. Chrome cuts a background page's own timers to one a minute;
         a wait kept here and answered by message is on time. Only this
         extension's own tabs, top frame, and never longer than ten minutes. */
      /* v17.85 — a jobs.workable.com board link → the company's own form on
         apply.workable.com (no account needed there). Matched on the exact
         title, then the city; anything less certain returns no url. */
      if (msg.type === 'UA_WORKABLE_RESOLVE') {
        if (!sender || sender.id !== chrome.runtime.id || !sender.tab) return;
        uaResolveWorkable(String(msg.id || '')).then((r) => { try { sendResponse(r); } catch (_) {} },
          (e) => { try { sendResponse({ url: '', why: String((e && e.message) || e) }); } catch (_) {} });
        return true;
      }

      // v17.93 — a page changed the queue: applied here, in turn with everything else that writes it.
      if (msg.type === 'UA_Q_CHANGE') {
        if (!sender || sender.id !== chrome.runtime.id || !msg.diff || typeof msg.diff !== 'object') return;
        withQueue((q) => { applyQueueDiff(q, msg.diff); return true; }).then((r) => { try { sendResponse({ ok: r === true }); } catch (_) {} });
        return true;
      }

      if (msg.type === 'UA_CLOCK') {
        if (!sender || sender.id !== chrome.runtime.id || !sender.tab || typeof sender.tab.id !== 'number') return;
        const ms = Math.max(0, Math.min(Number(msg.ms) || 0, 600000));
        setTimeout(() => { try { sendResponse({ ok: true }); } catch (_) {} }, ms);
        return true;
      }

      /* Your Workday engine (ua-wd-engine.js) reading your CV: the reader, with
         pdf.js, is put into that tab only now, never on every page. */
      if (msg.type === 'UA_WD_CV_LOAD') {
        if (!sender || sender.id !== chrome.runtime.id || !sender.tab) return;
        chrome.scripting.executeScript({ target: { tabId: sender.tab.id, frameIds: [sender.frameId || 0] }, files: ['ua-wd-cvtext.js'] })
          .then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
        return true;
      }

      /* A CAPTCHA (or any other human-only wall) in a background job tab. We do
         not answer it — that check exists for a reason. We make it visible and
         stop it silently eating the job: notify, mark the row, and hold the
         watchdog off while a person is genuinely needed rather than timing the
         job out from under them. */
      if (msg.type === 'UA_JOB_NEEDS_HUMAN') {
        (async () => {
          const tabId = sender && sender.tab && sender.tab.id;
          const jobId = tabId == null ? null : await jobIdForTab(tabId);
          if (!jobId) return sendResponse({ ok: false });
          let label = jobId;
          await withQueue((q) => {
            const j = q.find((x) => x.id === jobId);
            if (!j) return;
            label = j.title || j.url;
            if (msg.blocked) {
              j.needsHuman = { reason: msg.reason || 'captcha', provider: msg.provider || '', since: Date.now(), tabId };
              j.error = (msg.provider ? msg.provider + ' — ' : '') + 'waiting for you to solve it';
            } else {
              delete j.needsHuman;
              if (/waiting for you/.test(j.error || '')) j.error = null;
            }
          });
          if (msg.blocked) {
            log(`✋ ${label} — ${msg.provider || 'CAPTCHA'}: needs you. Its tab stays open; the queue carries on.`, 'err');
            notify('A job needs you', `${msg.provider || 'CAPTCHA'} on ${label}. Open that tab to solve it — the rest of the queue keeps running.`);
            // The job no longer counts against concurrency, so a slot just came
            // free. Use it now rather than waiting for the next watchdog tick.
            await fillSlots();
          } else {
            log(`✓ ${label} — challenge cleared, resuming`, 'ok');
          }
          sendResponse({ ok: true });
        })().catch(() => { try { sendResponse({ ok: false }); } catch (_) {} });
        return true;
      }

      /* Progress heartbeat from a running job tab. */
      if (msg.type === 'UA_JOB_PROGRESS') {
        (async () => {
          const tabId = sender && sender.tab && sender.tab.id;
          const jobId = tabId == null ? null : await jobIdForTab(tabId);
          if (!jobId) return sendResponse({ ok: false });
          await withQueue((q) => {
            const j = q.find((x) => x.id === jobId);
            if (!j || j.status !== 'applying') return;
            j.beatAt = Date.now();
            j.stage = String(msg.stage || '').slice(0, 60);
            if (typeof msg.pct === 'number') j.pct = msg.pct;
            // Time spent waiting for Job Genie's tailoring is not the job's.
            if (typeof msg.jgWaitMs === 'number') j.jgWaitMs = Math.max(0, msg.jgWaitMs);
            // Whether the tab is still doing work — lets the watchdog tell a slow
            // job (verification email, multi-page Workday) from a stuck one.
            j.working = !!msg.busy || (typeof msg.idleMs === 'number' && msg.idleMs < JOB_RECENT_PROGRESS_MS);
          });
          sendResponse({ ok: true });
        })().catch(() => { try { sendResponse({ ok: false }); } catch (_) {} });
        return true;
      }

      if (msg.type === 'UA_JOB_RESULT') {
        onResult({ id: msg.id, status: msg.status, error: msg.error, ts: msg.ts || Date.now() })
          .then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
        return true;
      }

      /* "Which tab am I?" — the one thing a content script cannot work out for
         itself, and the thing the in-page runner needs to survive a cross-origin
         navigation. window.name is the only per-tab scratch space a content
         script has, and Chrome CLEARS IT whenever a tab navigates between sites
         (window.name isolation). A CSV run drives ONE tab from greenhouse.io to
         lever.co to smartrecruiters.com, so the runner marker was wiped at the
         first cross-site hop. The service worker's view of a tab id is not
         affected by any of that. */
      /* "Reach into my frames too." Only the worker can do this — a content
         script cannot inject into a cross-origin frame — and until now only the
         Queue Manager ever asked. The single-tab runner drove the same job URLs
         with no way to see into an embedded form, so Workable embeds, iCIMS,
         SuccessFactors, Taleo and BrassRing were invisible to it and every one
         of them was written off as "not an application page". */
      /* Go to the next job WITHOUT giving the page a chance to object.

         The single-tab runner used to do `location.href = next`, and a page with
         a beforeunload handler answers that with "Leave site? Changes you made
         may not be saved." — a modal that stops the run dead until a human
         clicks Leave, after every single application.

         The MAIN-world shield neutralises those handlers, but it is a race: it
         only wraps listeners registered after it installs, and anything that
         re-patches addEventListener afterwards undoes it. Closing the tab is not
         a race. chrome.tabs.remove() is the one navigation a beforeunload
         handler has no say in, so the old tab is closed and the next job opens
         in a fresh one. The queue lives in storage, so nothing is lost. */
      if (msg.type === 'UA_NAV_NEXT') {
        const tabId = sender && sender.tab && sender.tab.id;
        const url = String((msg && msg.url) || '');
        if (tabId == null || !/^https?:\/\//i.test(url)) {
          try { sendResponse({ ok: false }); } catch (_) {}
          return false;
        }
        /* ONE tab, and never the front one unless it already was.
           "It keeps switching tabs — it's messing up my use of my PC." Every
           job used to open a NEW tab with active:true and close the old one,
           and Chrome brings an active:true tab to the front — so each job
           pulled you out of whatever tab you were working in.
           Now the same tab is navigated in place: no new tab, no activation,
           the strip does not move. The page's "Leave site?" handler is already
           disarmed by the MAIN-world hooks; if it somehow still holds the
           navigation, closing a tab is the one thing it cannot veto, so the
           old swap remains as a fallback — and even then the replacement is
           only active if the outgoing tab was the one you were looking at. */
        const was = sender.tab;
        closeRunTailorTabs();               // the finished job's Jobright tailor tab
        let started = false;
        const onUpd = (id, info) => { if (id === tabId && (info.status === 'loading' || info.url)) started = true; };
        try { chrome.tabs.onUpdated.addListener(onUpd); } catch (_) {}
        try { chrome.tabs.update(tabId, { url }, () => void chrome.runtime.lastError); } catch (_) {}
        setTimeout(() => {
          try { chrome.tabs.onUpdated.removeListener(onUpd); } catch (_) {}
          if (started) return;
          chrome.tabs.create({ url, active: !!was.active, [ALLOW_FRONT]: !!was.active, [OWN]: true, windowId: was.windowId, index: (was.index != null ? was.index : undefined) }, (t) => {
            void chrome.runtime.lastError;
            // The new tab is the runner now; hand the marker over before the old
            // one goes, so no tick in between sees a run with no tab.
            if (t && typeof t.id === 'number') set({ ua_runner_tab: t.id });
            try { chrome.tabs.remove(tabId, () => void chrome.runtime.lastError); } catch (_) {}
          });
        }, NAV_IN_PLACE_MS);
        try { sendResponse({ ok: true }); } catch (_) {}
        return false;
      }

      if (msg.type === 'UA_INJECT_FRAMES') {
        const tabId = sender && sender.tab && sender.tab.id;
        if (tabId != null) injectAllFrames(tabId);
        try { sendResponse({ ok: tabId != null }); } catch (_) {}
        return false;
      }

      if (msg.type === 'UA_WHICH_TAB') {
        const tabId = sender && sender.tab && sender.tab.id;
        sendResponse({ tabId: tabId == null ? null : tabId });
        // Replied already — false, or Chrome holds the port open for a second
        // reply that never comes and the caller sees "message channel closed".
        return false;
      }

      /* Pull-based assignment: a content script that booted after every push
         asks "which job am I?". Answering from the tab id makes assignment
         immune to redirect timing entirely. */
      if (msg.type === 'UA_MGR_WHOAMI') {
        (async () => {
          const tabId = sender && sender.tab && sender.tab.id;
          if (tabId == null || (await get(K.ACTIVE)) !== true) return sendResponse({ job: null });
          const jobId = await jobIdForTab(tabId);
          if (!jobId) return sendResponse({ job: null });
          await withQueue((q) => {
            const j = q.find((x) => x.id === jobId);
            if (j && j.status === 'applying') j.beatAt = Date.now();   // it's alive
          });
          const q = (await get(K.Q)) || [];
          const job = q.find((j) => j.id === jobId && j.status === 'applying');
          sendResponse({ job: job || null, settings: await settings() });
        })().catch(() => { try { sendResponse({ ok: false }); } catch (_) {} });
        return true;
      }

      if (msg.type === 'UA_MGR_CMD') {
        (async () => {
          try {
            switch (msg.cmd) {
              case 'start':  return sendResponse(await start(sender));
              case 'stop':   return sendResponse(await stop());
              case 'pause':  return sendResponse(await pause());
              case 'resume': return sendResponse(await resume());
              case 'kick':   await fillSlots(); return sendResponse({ ok: true });
              case 'add':    return sendResponse(await addUrl(msg.url, msg.meta));
              case 'openManager':
                chrome.tabs.create({ url: chrome.runtime.getURL('ua-queue.html') }, () => void chrome.runtime.lastError);
                return sendResponse({ ok: true });
              case 'state':  return sendResponse({
                ok: true,
                active: (await get(K.ACTIVE)) === true,
                paused: (await get(K.PAUSED)) === true,
                tabs: await tabMap(),
              });
              default: return sendResponse({ ok: false, reason: 'unknown-cmd' });
            }
          } catch (e) { sendResponse({ ok: false, reason: (e && e.message) || 'error' }); }
        })().catch(() => { try { sendResponse({ ok: false }); } catch (_) {} });
        return true;
      }
    });
  } catch (_) {}

  /* Context menu: reach the queue manager and enqueue pages without hunting
     through the puzzle menu. */
  /* Our own items only: removeAll also took SpeedyApply's two (it lives in
     this extension now), and theirs took ours. */
  const UA_MENU_IDS = ['ua-open-panel', 'ua-open-tab', 'ua-add-page', 'ua-open-jobright', 'ua-add-link', 'ua-open-debugger', 'ua-sa-settings', 'ua-sa-popup', 'ua-switch-toggle'];
  function removeOurMenus(done) {
    let left = UA_MENU_IDS.length;
    const one = () => { void chrome.runtime.lastError; if (--left === 0) done(); };
    UA_MENU_IDS.forEach((id) => { try { chrome.contextMenus.remove(id, one); } catch (_) { one(); } });
  }
  function installMenus() {
    try {
      removeOurMenus(() => {
        void chrome.runtime.lastError;
        /* v17.90: the Autofill switch on the toolbar icon's right-click menu, so
           it can be flipped without opening Jobright's panel on the page. */
        chrome.storage.local.get('ua_aa', (d) => {
          void chrome.runtime.lastError;
          chrome.contextMenus.create({ id: 'ua-switch-toggle', type: 'checkbox', checked: !!(d && d.ua_aa === true), title: 'Autofill on (fills, advances and submits by itself)', contexts: ['action'] }, () => void chrome.runtime.lastError);
        });
        chrome.contextMenus.create({ id: 'ua-open-panel', title: 'Jobright Queue Manager (side panel)', contexts: ['all'] }, () => void chrome.runtime.lastError);
        chrome.contextMenus.create({ id: 'ua-open-tab', title: 'Jobright Queue Manager (new tab)', contexts: ['all'] }, () => void chrome.runtime.lastError);
        chrome.contextMenus.create({ id: 'ua-add-page', title: 'Add this page to the Jobright queue', contexts: ['page'] }, () => void chrome.runtime.lastError);
        chrome.contextMenus.create({ id: 'ua-open-jobright', title: 'Open Jobright on this page', contexts: ['page', 'frame', 'selection', 'link', 'editable'] }, () => void chrome.runtime.lastError);
        chrome.contextMenus.create({ id: 'ua-add-link', title: 'Add link to the Jobright queue', contexts: ['link'] }, () => void chrome.runtime.lastError);
        chrome.contextMenus.create({ id: 'ua-open-debugger', title: 'Jobright Debugger (every job\'s timeline & errors)', contexts: ['all'] }, () => void chrome.runtime.lastError);
        // SpeedyApply (built in): its settings — profile & responses import — and its popup.
        chrome.contextMenus.create({ id: 'ua-sa-settings', title: 'SpeedyApply settings (profile, responses, Workday account)', contexts: ['all'] }, () => void chrome.runtime.lastError);
        chrome.contextMenus.create({ id: 'ua-sa-popup', title: 'SpeedyApply popup', contexts: ['all'] }, () => void chrome.runtime.lastError);
      });
    } catch (_) {}
  }
  try {
    chrome.contextMenus.onClicked.addListener((info, tab) => {
      try {
        if (info.menuItemId === 'ua-switch-toggle') {
          setSwitch(info.checked === true, 'icon menu').catch(() => {});
        } else if (info.menuItemId === 'ua-open-panel') {
          const wid = tab && tab.windowId;
          if (chrome.sidePanel && chrome.sidePanel.open && wid != null) {
            chrome.sidePanel.open({ windowId: wid }).catch(() => {
              chrome.tabs.create({ url: chrome.runtime.getURL('ua-queue.html') });
            });
          } else chrome.tabs.create({ url: chrome.runtime.getURL('ua-queue.html') });
        } else if (info.menuItemId === 'ua-open-debugger') {
          if (typeof self.__uaOpenDebugger === 'function') self.__uaOpenDebugger('');
          else chrome.tabs.create({ url: chrome.runtime.getURL('ua-debug.html') });
        } else if (info.menuItemId === 'ua-sa-settings') {
          chrome.tabs.create({ url: chrome.runtime.getURL('options.html#/profile'), [ALLOW_FRONT]: true, [OWN]: true });
        } else if (info.menuItemId === 'ua-sa-popup') {
          // Its toolbar popup, in a popup-sized window (the toolbar icon is Jobright's).
          chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 400, height: 640 }, () => void chrome.runtime.lastError);
        } else if (info.menuItemId === 'ua-open-tab') {
          chrome.tabs.create({ url: chrome.runtime.getURL('ua-queue.html') });
        } else if (info.menuItemId === 'ua-add-page') {
          addUrl((tab && tab.url) || info.pageUrl, { title: tab && tab.title });
        } else if (info.menuItemId === 'ua-add-link') {
          addUrl(info.linkUrl, {});
        } else if (info.menuItemId === 'ua-open-jobright' && tab && typeof tab.id === 'number') {
          // Exactly what Jobright's own toolbar icon does — on any page.
          markUserOpened(tab.id, tab.url || info.pageUrl);
          try { chrome.tabs.sendMessage(tab.id, { message: 'iconClicked' }, () => void chrome.runtime.lastError); } catch (_) {}
        }
      } catch (_) {}
    });
  } catch (_) {}

  /* ── THE ONE AUTOFILL SWITCH ───────────────────────────────────────────────
     One switch, `ua_aa`, for everything this extension does by itself. It is on
     the toolbar icon (badge ON / OFF / RUN, click for the switch), on a keyboard
     shortcut that switches it OFF from any tab (Alt+Shift+A, changeable at
     chrome://extensions/shortcuts), and in the sidebar as
     "🤖 Fully Automated" — all the same switch.

     OFF means nothing fills, clicks, submits or pops up:
       • our autofill and the Workday engine stand down (they already ask it);
       • SpeedyApply is told autofill is disabled (ua-switch-gate.js);
       • Jobright's helper is not loaded unless you open it on a tab yourself;
       • Jobright's "applied" popup is not sent to the tab;
       • "Leave site?" works as the site intended;
       • a running queue is stopped — its job tabs close and unfinished jobs go
         back into the queue, to be started again from the Queue Manager — and
         so is the single-tab runner.
     Turning it OFF from anywhere (popup, shortcut, sidebar, Alt+A) does all of it. */
  const SWITCH_KEYS = ['ua_aa', K.ACTIVE, K.PAUSED, K.OLD_RUNNER];
  async function switchState() {
    const d = await new Promise((r) => { try { chrome.storage.local.get(SWITCH_KEYS, (v) => { void chrome.runtime.lastError; r(v || {}); }); } catch (_) { r({}); } });
    const queue = d[K.ACTIVE] === true, runner = d[K.OLD_RUNNER] === true;
    return { on: d.ua_aa === true, queue, paused: d[K.PAUSED] === true, runner, running: queue || runner };
  }
  // One stop at a time: switching OFF from the toolbar also fires the storage listener below.
  let _stopping = null;
  function stopEverything(why) {
    if (_stopping) return _stopping;
    _stopping = (async () => {
      const st0 = await switchState();
      if (st0.queue) { await stop(); await log(`Autofill switched OFF (${why}) — queue stopped; unfinished jobs are back in the queue`, 'warn'); }
      if (st0.runner) { await set({ [K.OLD_RUNNER]: false }); await log(`Autofill switched OFF (${why}) — single-tab run stopped`, 'warn'); }
    })().catch(() => {}).finally(() => { _stopping = null; });
    return _stopping;
  }
  async function setSwitch(on, why) {
    await set({ ua_aa: !!on });
    if (!on) await stopEverything(why);
    await paintBadge();
    return switchState();
  }
  async function paintBadge() {
    try {
      if (!chrome.action) return;
      const st1 = await switchState();
      const [text, color, title] = st1.running
        ? ['RUN', '#d97706', 'Jobright Autofill — a run is going. Click to open Jobright; the Autofill switch there stops it.']
        : st1.on ? ['ON', '#059669', 'Jobright Autofill — autofill is ON. Click to open Jobright; right-click for the switch.']
          : ['OFF', '#6b7280', 'Jobright Autofill — autofill is OFF: nothing fills or pops up. Click to open Jobright on this page; right-click for the switch.'];
      chrome.action.setBadgeText({ text }, () => void chrome.runtime.lastError);
      chrome.action.setBadgeBackgroundColor({ color }, () => void chrome.runtime.lastError);
      try { chrome.action.setBadgeTextColor && chrome.action.setBadgeTextColor({ color: '#ffffff' }, () => void chrome.runtime.lastError); } catch (_) {}
      chrome.action.setTitle({ title }, () => void chrome.runtime.lastError);
    } catch (_) {}
  }
  self.__uaPaintBadge = paintBadge;
  try {
    chrome.storage.onChanged.addListener((c, area) => {
      if (area !== 'local' || !SWITCH_KEYS.some((k) => k in c)) return;
      // Switched OFF from the sidebar or Alt+A: the same as from the toolbar.
      if (c.ua_aa && c.ua_aa.oldValue === true && c.ua_aa.newValue !== true) stopEverything('switch');
      if (c.ua_aa && (c.ua_aa.oldValue === true) !== (c.ua_aa.newValue === true)) {
        const on = c.ua_aa.newValue === true;
        try { chrome.contextMenus.update('ua-switch-toggle', { checked: on }, () => void chrome.runtime.lastError); } catch (_) {}
        if (on) broadcastJobrightVisibility(); else onSwitchedOff();
      }
      paintBadge();
    });
  } catch (_) {}
  try {
    chrome.commands && chrome.commands.onCommand.addListener((cmd) => {
      // OFF only, like Alt+A in the page: switching ON is a deliberate click on
      // the switch, never a stray key (a stray Alt+A used to start applications).
      if (cmd !== 'ua-switch-off') return;
      setSwitch(false, 'keyboard shortcut').catch(() => {});
    });
  } catch (_) {}
  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || (msg.type !== 'UA_SWITCH' && msg.type !== 'UA_OPEN_JOBRIGHT')) return false;
      (async () => {
        if (msg.type === 'UA_OPEN_JOBRIGHT') {
          // Exactly what Jobright's own toolbar icon did before the switch took the icon.
          const tabId = msg.tabId;
          if (typeof tabId !== 'number') return sendResponse({ ok: false });
          await markUserOpened(tabId);
          try { chrome.tabs.sendMessage(tabId, { type: 'UA_JR_VISIBILITY', show: true }, () => void chrome.runtime.lastError); } catch (_) {}
          try { chrome.tabs.sendMessage(tabId, { message: 'iconClicked' }, () => void chrome.runtime.lastError); } catch (_) {}
          return sendResponse({ ok: true });
        }
        if (msg.op === 'get') return sendResponse(await switchState());
        return sendResponse(await setSwitch(msg.on === true, msg.source || 'toolbar'));
      })().catch(() => { try { sendResponse({ ok: false }); } catch (_) {} });
      return true;
    });
  } catch (_) {}

  /* Jobright's "applied" popup, sent by its worker to the tab after it sees a
     submission. With the switch OFF it reaches only a tab you opened Jobright on
     yourself (or jobright.ai, or a run's tab). */
  try {
    if (chrome.tabs && chrome.tabs.sendMessage) {
      const rawTabSend = chrome.tabs.sendMessage.bind(chrome.tabs);
      chrome.tabs.sendMessage = function (tabId, message, ...rest) {
        if (!message || typeof message !== 'object' || message.type !== 'atsAppliedSuccessPopup' || typeof tabId !== 'number') return rawTabSend(tabId, message, ...rest);
        const cb = rest.find((a) => typeof a === 'function');
        const opts = rest.filter((a) => typeof a !== 'function');
        const p = (async () => {
          let url = '';
          try { const t = await new Promise((r) => chrome.tabs.get(tabId, (v) => { void chrome.runtime.lastError; r(v); })); url = (t && (t.url || t.pendingUrl)) || ''; } catch (_) {}
          if (await jobrightAllowedIn(tabId, url)) return rawTabSend(tabId, message, ...opts);
          return undefined;   // autofill is OFF and you did not open Jobright here
        })();
        if (cb) { p.then((r) => cb(r), () => cb(undefined)); return undefined; }
        return p;
      };
    }
  } catch (_) {}

  /* Boot / restart recovery. The service worker is torn down when idle; every
     wake-up re-reconciles tabs and refills slots so a run never silently dies. */
  async function boot() {
    try {
      installMenus();
      paintBadge();
      // A single-tab run survives a worker restart, so pick its watch back up.
      if ((await get(K.OLD_RUNNER)) === true) armRunnerWatch();
      if ((await get(K.ACTIVE)) === true) {
        armWatchdog();
        await reconcileTabs();
        await log('Service worker resumed — reconciling running jobs', 'act');
        await fillSlots();
      }
    } catch (_) {}
  }
  /* The LinkedIn recruiter follow-up was removed; clear what it left in storage
     (its queue, sent log, template and settings). Harmless once they are gone. */
  const dropRemovedLinkedInFollowUp = () => {
    try {
      chrome.storage.local.remove(['ua_followup_queue', 'ua_followup_sent', 'ua_followup_enabled',
        'ua_followup_template', 'ua_followup_daily_cap', 'ua_followup_panel_snooze', 'ua_pending_insiders'], () => void chrome.runtime.lastError);
    } catch (_) {}
  };
  try { chrome.runtime.onInstalled.addListener(dropRemovedLinkedInFollowUp); } catch (_) {}
  try { chrome.runtime.onInstalled.addListener(() => { installMenus(); boot(); }); } catch (_) {}
  try { chrome.runtime.onStartup.addListener(boot); } catch (_) {}
  boot();
})();
