/**
 * ua-queue.js — Queue Manager UI for the Jobright CSV auto-apply automation.
 *
 * This page (a tab, or docked in Chrome's side panel) is now a pure VIEW. The
 * run itself is driven by ua-orchestrator.js inside the background service
 * worker, so closing this panel no longer kills the run, orphans job tabs, or
 * leaves jobs stuck on "applying". Everything here is either a render of
 * chrome.storage.local or a command message to the orchestrator.
 *
 * Storage keys are documented in ua-orchestrator.js.
 */
(function () {
  'use strict';

  const ST = chrome.storage.local;
  const K = {
    Q: 'ua_q', ACTIVE: 'ua_mgr_active', PAUSED: 'ua_mgr_paused', CONC: 'ua_mgr_concurrency',
    SETTINGS: 'ua_mgr_settings', LOG: 'ua_mgr_log', HISTORY: 'ua_app_history',
  };

  let queue = [];
  let history = [];
  let view = { filter: 'all', search: '' };
  let running = false, paused = false;

  const get = (k) => new Promise((r) => ST.get(k, (d) => { void chrome.runtime.lastError; r(d[k]); }));
  const set = (o) => new Promise((r) => ST.set(o, () => { void chrome.runtime.lastError; r(); }));
  const cmd = (c, extra) => new Promise((r) => {
    try { chrome.runtime.sendMessage(Object.assign({ type: 'UA_MGR_CMD', cmd: c }, extra || {}), (resp) => { void chrome.runtime.lastError; r(resp || {}); }); }
    catch (_) { r({}); }
  });
  const $ = (id) => document.getElementById(id);

  /* ─────────────────────────── helpers ─────────────────────────── */
  function fmtTs(ts) {
    if (!ts) return '—';
    const d = Date.now() - ts;
    if (d < 10000) return 'just now';
    if (d < 60000) return Math.round(d / 1000) + 's ago';
    if (d < 3600000) return Math.round(d / 60000) + 'm ago';
    if (d < 86400000) return Math.round(d / 3600000) + 'h ago';
    return Math.round(d / 86400000) + 'd ago';
  }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

  /* Only http(s) rows are ever accepted. This page runs with extension
     privileges, so a `javascript:` or `data:` cell in a CSV must never become a
     link href or a tab we open. */
  function isSafeUrl(u) {
    try { const p = new URL(String(u)).protocol; return p === 'http:' || p === 'https:'; }
    catch (_) { return false; }
  }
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
    let s = String(u == null ? '' : u).trim()
      .replace(/^[\s"'<([]+/, '')
      .replace(/[)\]}>"'.,;]+$/, '');
    if (!s) return '';
    if (!/^[a-z][a-z0-9+.-]*:/i.test(s) && /^[\w-]+(\.[\w-]+)+\//.test(s)) s = 'https://' + s;
    try {
      const x = new URL(s);
      if (x.protocol !== 'http:' && x.protocol !== 'https:') return '';
      x.hash = '';
      // Tracking noise makes identical jobs look like different URLs, which
      // defeats de-duplication across imports.
      for (const p of [...x.searchParams.keys()]) {
        if (/^(utm_[\w-]*|fbclid|gclid|msclkid|mc_cid|mc_eid|igshid|_ga|trk|trackingId)$/i.test(p)) x.searchParams.delete(p);
      }
      return x.href.replace(/\/$/, '');
    } catch (_) { return ''; }
  }
  function detectBoard(url) {
    const P = [[/greenhouse/i, 'Greenhouse'], [/lever\.co/i, 'Lever'], [/myworkday|workday/i, 'Workday'],
      [/ashbyhq/i, 'Ashby'], [/icims/i, 'iCIMS'], [/smartrecruiters/i, 'SmartRecruiters'],
      [/workable/i, 'Workable'], [/breezy/i, 'Breezy'], [/jobvite/i, 'Jobvite'],
      [/bamboohr/i, 'BambooHR'], [/taleo|oraclecloud/i, 'Oracle/Taleo'], [/successfactors/i, 'SuccessFactors'],
      [/linkedin\.com/i, 'LinkedIn'], [/indeed\.com/i, 'Indeed'], [/rippling/i, 'Rippling'],
      [/recruitee/i, 'Recruitee'], [/teamtailor/i, 'Teamtailor'], [/ziprecruiter/i, 'ZipRecruiter'],
      [/jazz\.co|applytojob/i, 'JazzHR'], [/eightfold/i, 'Eightfold'], [/paylocity/i, 'Paylocity'],
      [/adp\.com/i, 'ADP'], [/jobright\.ai/i, 'Jobright'], [/dover/i, 'Dover'], [/pinpointhq/i, 'Pinpoint'],
      [/joinhandshake/i, 'Handshake'], [/usajobs\.gov/i, 'USAJOBS'], [/phenom/i, 'Phenom']];
    for (const [re, n] of P) if (re.test(url)) return n;
    return 'Career';
  }

  /* ─────────────────────────── CSV ─────────────────────────── */
  /* RFC-4180 parser with delimiter sniffing. Real exports are comma, semicolon
     (European Excel), tab (pasted spreadsheets) or pipe delimited, and often
     carry a UTF-8 BOM that used to break header detection. */
  function sniffDelimiter(text) {
    const line = text.split(/\r?\n/).find((l) => l.trim()) || '';
    let best = ',', bestN = 0;
    for (const d of [',', ';', '\t', '|']) {
      const n = line.split(d).length - 1;
      if (n > bestN) { bestN = n; best = d; }
    }
    return bestN ? best : ',';
  }
  function parseCsv(text, delim) {
    const rows = [];
    let row = [], field = '', inQ = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i], nx = text[i + 1];
      if (inQ) {
        if (ch === '"' && nx === '"') { field += '"'; i++; }
        else if (ch === '"') inQ = false;
        else field += ch;
      } else if (ch === '"') inQ = true;
      else if (ch === delim) { row.push(field); field = ''; }
      else if (ch === '\r') { /* handled by \n */ }
      else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
      else field += ch;
    }
    if (field.length || row.length) { row.push(field); rows.push(row); }
    return rows.filter((r) => r.length && r.some((c) => c.trim()));
  }

  /* Pull the job URL out of a row however it was written: a dedicated column, a
     bare URL in any cell, a markdown/HTML link, or a hostname without a scheme. */
  function urlFromRow(row, urlIdx, skip) {
    // The posting column first, as written. Then any other cell, except the
    // company/profile columns and links that are plainly not a posting.
    if (urlIdx != null && row[urlIdx] != null) {
      const cell = String(row[urlIdx]).trim();
      const m = cell.match(/https?:\/\/[^\s,"'<>)\]]+/i);
      const u = m ? normUrl(m[0]) : normUrl(cell);
      if (u && /^https?:\/\/[^/]+\./i.test(u)) return u;
    }
    for (let i = 0; i < row.length; i++) {
      if (i === urlIdx || (skip && skip.includes(i))) continue;
      const cell = String(row[i] == null ? '' : row[i]).trim();
      if (!cell) continue;
      const m = cell.match(/https?:\/\/[^\s,"'<>)\]]+/i);
      let u = m ? normUrl(m[0]) : '';
      if (!u) { u = normUrl(cell); if (!(u && /^https?:\/\/[^/]+\./i.test(u))) u = ''; }
      if (u && !isNonJobUrl(u)) return u;
    }
    return '';
  }
  /* v17.85 — which column holds the job. A real export usually has more than one
     link per row: the posting, the company website, the company's LinkedIn page.
     The last header that said "url" used to win ("Job URL, Company URL" queued the
     company's homepage), and the sidebar took the first link in the row. Now the
     posting column is scored, company/profile columns are never read for the job
     link, and a link that is plainly not a posting (a bare homepage, a LinkedIn
     company or person page, a search page) is skipped when a row is scanned. */
  function csvHeaderMap(cells) {
    const map = { url: null, title: null, company: null, skip: [], hasHeader: false };
    let best = 0;
    (cells || []).forEach((raw, i) => {
      const c = String(raw == null ? '' : raw).trim().toLowerCase();
      if (!c || /^https?:/i.test(c) || /^[\w-]+(\.[\w-]+)+\//.test(c)) return;
      const jobWord = /\b(job|jobs|apply|application|posting|vacancy|listing|position|role|opening)\b/.test(c);
      const notJob = !jobWord && /\b(company|companies|employer|organi[sz]ation|website|homepage|home page|domain|logo|linkedin|glassdoor|crunchbase|twitter|facebook|instagram|profile|recruiter|hiring manager|contact|email|e-mail|avatar|image|photo|source)\b/.test(c);
      if (notJob) map.skip.push(i);
      if (/\b(url|urls|link|links|href|apply)\b/.test(c) || /^(job|posting|listing)$/.test(c)) {
        map.hasHeader = true;
        if (!notJob) { const s = 1 + (jobWord ? 2 : 0); if (s > best) { best = s; map.url = i; } }
        return;
      }
      if (map.title == null && /\b(title|position|role)\b/.test(c) && !/\b(id|level|type|category|function|department|company|count|number|status|date|seniority)\b/.test(c)) { map.title = i; map.hasHeader = true; return; }
      if (map.company == null && /\b(company|employer|organi[sz]ation)\b/.test(c) && !/\b(url|link|website|linkedin|size|industry|id|logo|type|location|domain|description|rating|stage|funding|headcount|employees|sector|hq)\b/.test(c)) { map.company = i; map.hasHeader = true; return; }
      if (/^(status|date|location|salary|notes?|source|applied|date applied|posted|description|seniority|level|type|remote)$/.test(c)) map.hasHeader = true;
    });
    return map;
  }
  function isNonJobUrl(u) {
    let x;
    try { x = new URL(u); } catch (_) { return true; }
    const host = x.hostname.toLowerCase().replace(/^www\./, '');
    const path = x.pathname.replace(/\/+$/, '');
    if (!path && !x.search) return true;                                   // a bare homepage
    if (/(^|\.)linkedin\.com$/.test(host) && /^\/(company|in|school|pub|feed|showcase|groups|posts)(\/|$)/i.test(path)) return true;
    if (/(^|\.)(google|bing|duckduckgo|yahoo)\.[a-z.]+$/.test(host) && /^\/(search|html)?$/i.test(path)) return true;
    if (/(^|\.)(crunchbase\.com|twitter\.com|x\.com|facebook\.com|instagram\.com|youtube\.com|tiktok\.com|github\.com)$/.test(host)) return true;
    if (/(^|\.)glassdoor\.[a-z.]+$/.test(host) && /\/(Overview|Reviews|Salary|Salaries|Interview)\b/i.test(path)) return true;
    return false;
  }


  async function importText(text, sourceName) {
    text = String(text || '').replace(/^﻿/, '');   // strip BOM
    if (!text.trim()) return log('Nothing to import', 'err');
    // Excel's "sep=;" first line names the delimiter; it is not a row.
    const sep = /^sep=(.)\r?\n/i.exec(text);
    if (sep) text = text.slice(sep[0].length);
    const rows = parseCsv(text, sep ? sep[1] : sniffDelimiter(text));
    if (!rows.length) return log('CSV is empty', 'err');

    const map = csvHeaderMap(rows[0]);
    let hasHeader = map.hasHeader;
    // A header row with no recognised URL column still gets skipped as long as
    // it clearly isn't data (no URL anywhere in it).
    if (!hasHeader && !urlFromRow(rows[0]) && rows.length > 1) hasHeader = true;
    if (!hasHeader) map.skip = [];

    const applied = new Set(history.filter((h) => h.status === 'applied').map((h) => jobIdentity(h.url)));
    const skipApplied = $('optSkip').checked;
    const have = new Set(queue.map((j) => jobIdentity(j.url)));
    const additions = [];
    let dupes = 0, bad = 0, alreadyApplied = 0;

    const badRows = [];
    const body = hasHeader ? rows.slice(1) : rows;
    for (let ri = 0; ri < body.length; ri++) {
      const r = body[ri];
      const url = urlFromRow(r, map.url, map.skip);
      if (!url || !isSafeUrl(url)) {
        bad++;
        // The spreadsheet's own row number (header = row 1), so it can be found and fixed.
        const n = ri + (hasHeader ? 2 : 1);
        const label = ((map.title != null && r[map.title]) || (map.company != null && r[map.company]) || '').trim();
        if (badRows.length < 5) badRows.push('row ' + n + (label ? ' (' + label.slice(0, 40) + ')' : ''));
        continue;
      }
      const ident = jobIdentity(url);
      if (have.has(ident)) { dupes++; continue; }
      if (skipApplied && applied.has(ident)) { alreadyApplied++; continue; }
      have.add(ident);
      additions.push({
        id: uid(),
        url,
        title: (map.title != null && (r[map.title] || '').trim()) || url.replace(/^https?:\/\/(www\.)?/, '').slice(0, 60),
        status: 'pending',
        addedAt: Date.now(),
        jobBoard: detectBoard(url),
        companyName: (map.company != null && (r[map.company] || '').trim()) || '',
        error: null, startedAt: null, completedAt: null, duration: null,
      });
    }

    if (additions.length) {
      await mutateQ((q) => { q.push(...additions); });
    } else {
      render();
    }
    const parts = [`${additions.length} added`];
    if (dupes) parts.push(`${dupes} duplicate${dupes === 1 ? '' : 's'}`);
    if (alreadyApplied) parts.push(`${alreadyApplied} already applied`);
    if (bad) parts.push(`${bad} without a job link`);
    log(`${sourceName ? sourceName + ': ' : 'Import: '}${parts.join(', ')}`, !additions.length ? 'err' : bad ? 'warn' : 'ok');
    if (badRows.length) log(`Not added — no job link in ${badRows.join(', ')}${bad > badRows.length ? ` and ${bad - badRows.length} more` : ''}`, 'warn');
  }

  /* Every failure with its reason, grouped and counted, as plain text.
     A run that reports "15 failed" and nothing else cannot be acted on — the
     reasons are all recorded per job, they were just never anywhere you could
     get at them in one go. Grouped because fifteen failures are usually three
     causes, and the counts are what say which one to fix first. */
  /* The whole recorder, as one block of text. "Copy failures" covers the run
     you just did; this covers everything the extension has ever seen — which
     ATS are working, which are not, and the exact questions it could not
     answer. Downloaded as well as copied, because a long report is past what
     most places will take on a paste. */
  /* Show the report before doing anything with it. Copying and downloading
     silently — which is what this did — leaves you with no idea whether it
     worked or what is in it, and reading it is the point: the fix list is in
     there, not in the file name. */
  function extractDiagnostics() {
    const box = $('diagBox');
    box.value = 'Reading…';
    try { $('diagDlg').showModal(); } catch (_) { $('diagDlg').setAttribute('open', ''); }
    chrome.runtime.sendMessage({ type: 'UA_DIAG_REPORT' }, (r) => {
      void chrome.runtime.lastError;
      box.value = (r && r.text) ||
        'Diagnostics unavailable — the service worker did not answer.\n\n' +
        'Reload the extension at chrome://extensions and run a batch, then try again.';
      box.scrollTop = 0;
    });
  }

  function downloadDiagnostics() {
    const text = $('diagBox').value || '';
    if (!text.trim()) return;
    try {
      const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `jobright-diagnostics-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.txt`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      log('Diagnostics downloaded', 'ok');
    } catch (_) { log('Could not download — select the text and copy it instead', 'err'); }
  }

  function copyFailures() {
    const bad = queue.filter((j) => j.status === 'failed' || j.status === 'timeout' || j.status === 'skipped');
    if (!bad.length) { log('No failures to copy', 'ok'); return; }
    const byReason = new Map();
    for (const j of bad) {
      const key = `${j.status}: ${j.error || 'no reason recorded'}`;
      if (!byReason.has(key)) byReason.set(key, []);
      byReason.get(key).push(j.url);
    }
    const groups = [...byReason.entries()].sort((a, b) => b[1].length - a[1].length);
    const done = queue.filter((j) => j.status === 'done').length;
    const out = [
      `Jobright queue — ${queue.length} jobs, ${done} applied, ${bad.length} not`,
      '',
    ];
    for (const [reason, urls] of groups) {
      out.push(`${urls.length}x  ${reason}`);
      for (const u of urls.slice(0, 8)) out.push(`      ${u}`);
      if (urls.length > 8) out.push(`      …and ${urls.length - 8} more`);
      out.push('');
    }
    const text = out.join('\n');
    const ok = () => log(`Copied ${bad.length} failure${bad.length === 1 ? '' : 's'} in ${groups.length} group${groups.length === 1 ? '' : 's'}`, 'ok');
    try {
      navigator.clipboard.writeText(text).then(ok, () => fallbackCopy(text, ok));
    } catch (_) { fallbackCopy(text, ok); }
  }
  // Clipboard access can be refused in a side panel; a textarea always works.
  function fallbackCopy(text, ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      ok();
    } catch (_) { log('Could not copy — use Export CSV instead', 'err'); }
  }

  function exportCsv() {
    const cols = ['url', 'title', 'companyName', 'jobBoard', 'status', 'error', 'addedAt', 'startedAt', 'completedAt', 'duration'];
    const esc = (v) => { v = String(v == null ? '' : v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
    const csv = [cols.join(',')].concat(queue.map((j) => cols.map((c) => esc(j[c])).join(','))).join('\n');
    const url = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `jobright-queue-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    log(`Exported ${queue.length} jobs`, 'ok');
  }

  /* ─────────────────────────── state ─────────────────────────── */
  async function loadQ() { queue = (await get(K.Q)) || []; }
  /* Read-modify-write against fresh storage: job tabs and the service worker
     write ua_q too, so writing a stale in-memory array would clobber results. */
  async function mutateQ(fn) {
    await loadQ();
    const before = JSON.parse(JSON.stringify(queue));
    fn(queue);
    const diff = queueDiff(before, queue);
    if (!queueDiffEmpty(diff)) {
      const ok = await new Promise((res) => {
        const t = setTimeout(() => res(false), 4000);
        try { chrome.runtime.sendMessage({ type: 'UA_Q_CHANGE', diff }, (r) => { void chrome.runtime.lastError; clearTimeout(t); res(!!(r && r.ok)); }); }
        catch (_) { clearTimeout(t); res(false); }
      });
      if (ok) await loadQ(); else await set({ [K.Q]: queue });
    }
    render();
  }
  /* v17.93 — what THIS page changed in the queue since it last read or saved it:
     { set: {id: changed fields}, add: [new jobs], gone: [removed ids], order }.
     The service worker applies it to the stored queue, one change at a time, so
     two pages saving at once no longer undo each other. */
  function queueDiff(before, now) {
    const was = new Map(before.map((j) => [j.id, j])), ids = new Set(now.map((j) => j.id));
    const d = { set: {}, add: [], gone: before.filter((j) => !ids.has(j.id)).map((j) => j.id), order: null };
    for (const j of now) {
      const o = was.get(j.id);
      if (!o) { d.add.push(j); continue; }
      const ch = {};
      for (const k of new Set([...Object.keys(o), ...Object.keys(j)])) if (JSON.stringify(o[k]) !== JSON.stringify(j[k])) ch[k] = j[k] === undefined ? null : j[k];
      if (Object.keys(ch).length) d.set[j.id] = ch;
    }
    const kept = before.filter((j) => ids.has(j.id)).map((j) => j.id), nowKept = now.filter((j) => was.has(j.id)).map((j) => j.id);
    if (kept.join('\n') !== nowKept.join('\n') || (d.add.length && was.has((now[now.length - 1] || {}).id))) d.order = now.map((j) => j.id);
    return d;
  }
  const queueDiffEmpty = (d) => !d.add.length && !d.gone.length && !d.order && !Object.keys(d.set).length;

  /* ─────────────────────────── log ─────────────────────────── */
  /* The log lives in storage so it survives the panel being closed and reopened
     — the whole point of moving the engine into the service worker. */
  async function renderLog() {
    const buf = (await get(K.LOG)) || [];
    const el = $('log');
    el.textContent = '';
    for (const raw of buf.slice(-60)) {
      let e;
      try { e = JSON.parse(raw); } catch (_) { continue; }
      const div = document.createElement('div');
      if (e.c) div.className = e.c;
      div.textContent = new Date(e.t).toTimeString().slice(0, 8) + '  ' + e.m;
      el.appendChild(div);
    }
    el.scrollTop = el.scrollHeight;
  }
  async function log(msg, cls) {
    const buf = (await get(K.LOG)) || [];
    buf.push(JSON.stringify({ t: Date.now(), m: msg, c: cls || '' }));
    while (buf.length > 200) buf.shift();
    await set({ [K.LOG]: buf });   // storage.onChanged re-renders
  }

  /* ─────────────────────────── render ─────────────────────────── */
  function counts() {
    const c = { all: queue.length, pending: 0, applying: 0, done: 0, failed: 0, timeout: 0, skipped: 0 };
    for (const j of queue) c[j.status] = (c[j.status] || 0) + 1;
    return c;
  }

  function render() {
    const c = counts();
    $('counter').textContent = c.all + (c.all === 1 ? ' job' : ' jobs');

    const stats = [
      ['all', 'Total', c.all, ''],
      ['pending', 'Pending', c.pending, 's-pending'],
      ['applying', 'Applying', c.applying, 's-applying'],
      ['done', 'Done', c.done, 's-done'],
      ['failed', 'Failed', c.failed + c.timeout, 's-failed'],
      ['skipped', 'Skipped', c.skipped, 's-skipped'],
    ];
    const statsEl = $('stats');
    statsEl.textContent = '';
    for (const [key, label, n, cls] of stats) {
      const d = document.createElement('div');
      d.className = 'stat ' + cls + (view.filter === key ? ' sel' : '');
      d.dataset.filter = key;
      d.title = 'Filter by ' + label.toLowerCase();
      const b = document.createElement('b');
      b.textContent = String(n);
      d.appendChild(b);
      d.appendChild(document.createTextNode(label));
      if (!n && key !== 'all') d.classList.add('zero');
      statsEl.appendChild(d);
    }

    // Buttons with nothing to act on are disabled, not silently a no-op.
    const nFail = c.failed + c.timeout;
    if ($('btnRetry')) $('btnRetry').disabled = !nFail;
    if ($('btnCopyFails')) $('btnCopyFails').disabled = !(nFail + c.skipped);
    if ($('btnClearDone')) $('btnClearDone').disabled = !c.done;
    if ($('btnClearAll')) $('btnClearAll').disabled = !c.all;

    const doneish = c.done + c.failed + c.timeout + c.skipped;
    const pw = $('progressWrap');
    if (c.all && (c.applying || (doneish && doneish < c.all))) {
      pw.classList.add('show');
      const pct = Math.round(doneish / c.all * 100);
      $('progressPct').textContent = pct + '%';
      $('progressFill').style.width = pct + '%';
      $('progressLabel').textContent = c.applying
        ? `Applying to ${c.applying} job${c.applying > 1 ? 's' : ''}…`
        : (running ? 'Run progress' : 'Paused / stopped');
    } else pw.classList.remove('show');

    const q = view.search.toLowerCase();
    const visible = queue.filter((j) => {
      if (view.filter === 'failed') { if (j.status !== 'failed' && j.status !== 'timeout') return false; }
      else if (view.filter !== 'all' && j.status !== view.filter) return false;
      if (q && !((j.url + ' ' + (j.title || '') + ' ' + (j.companyName || '')).toLowerCase().includes(q))) return false;
      return true;
    });

    const tbl = $('tbl'), empty = $('empty'), rowCount = $('rowCount');
    if (!queue.length) {
      tbl.classList.add('hidden');
      rowCount.classList.add('hidden');
      empty.classList.remove('hidden');
      return;
    }
    empty.classList.add('hidden');
    tbl.classList.remove('hidden');

    const tbody = $('tbody');
    tbody.textContent = '';
    if (!visible.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 6;
      td.style.cssText = 'padding:24px;text-align:center;color:#64748b';
      td.textContent = 'Nothing matches this filter.';
      tr.appendChild(td);
      tbody.appendChild(tr);
    }
    // Cap the DOM at 400 rows — a 5,000-row CSV used to lock the panel up.
    const shown = visible.slice(0, 400);
    for (let i = 0; i < shown.length; i++) {
      const j = shown[i];
      const tr = document.createElement('tr');

      const tdN = document.createElement('td');
      tdN.textContent = String(i + 1);
      tr.appendChild(tdN);

      const tdS = document.createElement('td');
      const badge = document.createElement('span');
      const blocked = !!(j.needsHuman && j.needsHuman.since);
      badge.className = 'badge ' + (blocked ? 'b-needsyou' : 'b-' + j.status);
      badge.textContent = blocked ? 'needs you' : j.status;
      if (blocked) badge.title = (j.needsHuman.provider || 'CAPTCHA') + ' — open the tab and solve it';
      tdS.appendChild(badge);
      tr.appendChild(tdS);

      const tdJ = document.createElement('td');
      const a = document.createElement('a');
      a.className = 'url';
      a.textContent = j.title || j.url;
      a.title = j.url;
      if (isSafeUrl(j.url)) { a.href = j.url; a.target = '_blank'; a.rel = 'noopener noreferrer'; }
      tdJ.appendChild(a);
      // v17.85 — which employer: "ML Engineer" alone does not say which job it is.
      if (j.companyName) {
        const co = document.createElement('span');
        co.className = 'co-txt';
        co.textContent = j.companyName;
        tdJ.appendChild(co);
      }
      if (j.status === 'applying' && j.stage) {
        const st = document.createElement('span');
        st.className = 'stage-txt';
        const idle = j.beatAt ? Math.round((Date.now() - j.beatAt) / 1000) : null;
        st.textContent = (j.pct != null ? j.pct + '% · ' : '') + j.stage + (idle != null && idle > 20 ? ` · idle ${idle}s` : '');
        st.title = 'What this job is currently doing';
        tdJ.appendChild(st);
      }
      if (j.error) {
        const e = document.createElement('span');
        e.className = 'err-txt';
        e.textContent = j.error;
        e.title = j.error;
        tdJ.appendChild(e);
      }
      tr.appendChild(tdJ);

      const tdB = document.createElement('td');
      tdB.textContent = j.jobBoard || '—';
      tr.appendChild(tdB);

      const tdW = document.createElement('td');
      tdW.textContent = fmtTs(j.completedAt || j.startedAt || j.addedAt);
      tr.appendChild(tdW);

      const tdA = document.createElement('td');
      tdA.style.whiteSpace = 'nowrap';
      if (j.needsHuman && j.needsHuman.tabId != null) {
        const open = document.createElement('button');
        open.className = 'rowbtn';
        open.dataset.focus = String(j.needsHuman.tabId);
        open.title = 'Open this job\'s tab so you can solve the challenge';
        open.textContent = '↗';
        tdA.appendChild(open);
      }
      if (j.status !== 'pending' && j.status !== 'applying') {
        const retry = document.createElement('button');
        retry.className = 'rowbtn';
        retry.dataset.retry = j.id;
        retry.title = 'Queue this job again';
        retry.textContent = '↻';
        tdA.appendChild(retry);
      }
      const del = document.createElement('button');
      del.className = 'rowbtn del';
      del.dataset.del = j.id;
      del.title = 'Remove';
      del.textContent = '✕';
      tdA.appendChild(del);
      tr.appendChild(tdA);

      tbody.appendChild(tr);
    }
    if (visible.length > shown.length) {
      rowCount.classList.remove('hidden');
      rowCount.textContent = `Showing ${shown.length} of ${visible.length} matching jobs — use search or a status filter to narrow down.`;
    } else rowCount.classList.add('hidden');
  }

  function setRunning(on, isPaused) {
    running = on; paused = !!isPaused;
    $('pulse').classList.toggle('on', on && !paused);
    $('pulse').classList.toggle('paused', on && paused);
    $('btnStart').disabled = on;
    $('btnStop').disabled = !on;
    $('btnPause').disabled = !on;
    $('btnPause').textContent = paused ? 'Resume' : 'Pause';
  }

  /* ─────────────────────────── settings ─────────────────────────── */
  async function saveSettings() {
    await set({
      [K.SETTINGS]: {
        skipApplied: $('optSkip').checked,
        tailor: $('optTailor').checked,
        jobTimeoutMs: Math.max(1, Math.min(30, parseInt($('optTimeout').value, 10) || 3)) * 60000,
        stallMs: Math.max(5, Math.min(600, parseInt($('optStall').value, 10) || 15)) * 1000,
        humanGraceMs: Math.max(0.5, Math.min(30, parseFloat($('optHuman').value) || 1)) * 60000,
      },
      // The content script reads these two directly for the in-page runner too.
      // Parallel tabs. The orchestrator reads this key directly when it refills
      // slots, so a change takes effect on the very next job — no restart.
      ua_mgr_concurrency: Math.max(1, Math.min(12, parseInt($('optConc').value, 10) || 3)),
      ua_skip_applied: $('optSkip').checked,
      ua_queue_tailor: $('optTailor').checked,
    });
  }

  /* ─────────────────────────── wiring ─────────────────────────── */
  $('btnStart').addEventListener('click', async () => {
    await saveSettings();
    const r = await cmd('start');
    if (r && r.ok === false && r.reason === 'empty') log('No pending jobs — import a CSV first', 'err');
  });
  $('btnStop').addEventListener('click', () => cmd('stop'));
  $('btnPause').addEventListener('click', () => cmd(paused ? 'resume' : 'pause'));

  $('btnImport').addEventListener('click', () => $('csvFile').click());
  $('csvFile').addEventListener('change', async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    for (const f of files) {
      const text = await f.text().catch(() => '');
      await importText(text, f.name);
    }
  });

  // Drag & drop a CSV anywhere on the panel.
  let dragDepth = 0;
  document.addEventListener('dragenter', (e) => { e.preventDefault(); if (++dragDepth === 1) document.body.classList.add('drag'); });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('drag'); } });
  document.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('drag');
    const files = e.dataTransfer && e.dataTransfer.files ? [...e.dataTransfer.files] : [];
    if (files.length) {
      for (const f of files) await importText(await f.text().catch(() => ''), f.name);
      return;
    }
    const text = e.dataTransfer && e.dataTransfer.getData('text');
    if (text) await importText(text, 'Dropped text');
  });

  const dlg = $('pasteDlg');
  $('btnPaste').addEventListener('click', () => { $('pasteBox').value = ''; dlg.showModal(); $('pasteBox').focus(); });
  $('pasteCancel').addEventListener('click', () => dlg.close());
  $('pasteAdd').addEventListener('click', async () => {
    const text = $('pasteBox').value;
    dlg.close();
    await importText(text, 'Pasted');
  });

  $('btnExport').addEventListener('click', exportCsv);
  $('btnCopyFails').addEventListener('click', copyFailures);
  $('btnDiag').addEventListener('click', extractDiagnostics);
  // One file with everything the Debugger and the recorder have.
  $('btnDebugDl').addEventListener('click', () => {
    const b = $('btnDebugDl'), t = b.textContent;
    b.textContent = 'Preparing…';
    chrome.runtime.sendMessage({ type: 'UA_DBG_BUNDLE', page: { url: location.href, userAgent: navigator.userAgent } }, (r) => {
      void chrome.runtime.lastError;
      if (r && r.ok && r.json) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([r.json], { type: 'application/json' }));
        a.download = r.name; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 3000);
        b.textContent = 'Saved';
      } else b.textContent = 'Could not prepare it';
      setTimeout(() => (b.textContent = t), 2500);
    });
  });
  // The Debugger: every job's timeline, fields and errors (ua-debug.html).
  $('btnDebugger').addEventListener('click', () => { try { chrome.tabs.create({ url: chrome.runtime.getURL('ua-debug.html') }); } catch (_) { window.open('ua-debug.html', '_blank'); } });
  // Verification codes from the signed-in Gmail (see ua-mailbox.js, findViaGmailSession).
  get('ua_mail_gmail_session').then((v) => { $('optGmailSession').checked = v === true; });
  $('optGmailSession').addEventListener('change', async (e) => {
    await set({ ua_mail_gmail_session: !!e.target.checked });
    log(e.target.checked ? 'Verification codes will be read from your signed-in Gmail' : 'Stopped reading codes from Gmail', e.target.checked ? 'ok' : '');
  });
  /* ── QUESTIONS TO ANSWER (the idea behind LazyApply's question bank) ───────
     The recorder keeps every required question the autofill had no answer for
     (ua_diag_q). Answering one here writes it into the same three stores a
     question you answer on a live form goes into — the saved-response bank, the
     exact answer bank, and the "you gave this one" list — so the next application
     that asks it is filled with your answer and the knockout guard leaves it be.
     Built with DOM nodes, never innerHTML: question text comes from web pages. */
  const normKey = (q) => String(q || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const qKeywords = (q) => String(q || '').toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter((w) => w.length > 2).slice(0, 12);
  async function saveQuestionAnswer(question, answer) {
    question = String(question || '').replace(/\s+/g, ' ').trim();
    answer = String(answer || '').trim();
    if (!question || !answer) return false;
    const key = normKey(question);
    const bank = (await get('ua_answers')) || {};
    bank[key] = answer;
    const manual = (await get('ua_manual_answer_keys')) || {};
    manual[key] = Date.now();
    const saved = (await get('ua_saved_responses')) || [];
    const kws = qKeywords(question);
    if (kws.length >= 2) {
      const sig = kws.slice().sort().join('|');
      const hit = saved.find((r) => (r.keywords || []).slice().sort().join('|') === sig);
      if (hit) { hit.response = answer; hit.manual = true; delete hit.seeded; hit.updatedAt = Date.now(); }
      else saved.push({ keywords: kws, response: answer, manual: true, appearances: 1, createdAt: Date.now(), updatedAt: Date.now() });
    }
    await set({ ua_answers: bank, ua_manual_answer_keys: manual, ua_saved_responses: saved });
    return true;
  }
  async function renderQuestions() {
    const list = $('qList');
    while (list.firstChild) list.removeChild(list.firstChild);
    const qs = (await get('ua_diag_q')) || {};
    const rows = Object.keys(qs).map((k) => {
      const i = k.indexOf('|');
      return { key: k, ats: k.slice(0, i), label: k.slice(i + 1), n: qs[k].n || 0, kind: qs[k].kind || '' };
    }).sort((a, b) => b.n - a.n);
    if (!rows.length) {
      const p = document.createElement('p'); p.className = 'dlg-note';
      p.textContent = 'Nothing waiting — no unanswered required questions recorded yet. Run a batch and come back.';
      list.appendChild(p); return;
    }
    for (const r of rows.slice(0, 80)) {
      const row = document.createElement('div'); row.className = 'dlg-row';
      const q = document.createElement('div'); q.className = 'q'; q.textContent = r.label;
      const meta = document.createElement('div'); meta.className = 'meta';
      meta.textContent = `${r.n}× · ${r.ats}${r.kind ? ' · ' + r.kind : ''}`;
      const input = document.createElement('input'); input.type = 'text'; input.placeholder = 'Your answer (e.g. Yes, No, 5, Dublin…)';
      const save = document.createElement('button'); save.className = 'b-accent'; save.textContent = 'Save';
      const skip = document.createElement('button'); skip.textContent = 'Dismiss'; skip.title = 'Remove from this list without answering';
      const done = async (answered) => {
        const all = (await get('ua_diag_q')) || {};
        delete all[r.key];
        await set({ ua_diag_q: all });
        row.remove();
        log(answered ? `Saved your answer to "${r.label.slice(0, 60)}" — it will be used from now on` : `Dismissed "${r.label.slice(0, 60)}"`, answered ? 'ok' : '');
      };
      save.addEventListener('click', async () => { if (await saveQuestionAnswer(r.label, input.value)) await done(true); else input.focus(); });
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save.click(); });
      skip.addEventListener('click', () => done(false));
      row.append(q, meta, input, save, skip);
      list.appendChild(row);
    }
  }
  $('btnQuestions').addEventListener('click', async () => {
    await renderQuestions();
    try { $('qDlg').showModal(); } catch (_) { $('qDlg').setAttribute('open', ''); }
  });
  $('qClose').addEventListener('click', () => $('qDlg').close());

  /* ── SITE LOGINS (the idea behind LazyApply's per-ATS credentials) ─────────
     One shared email/password creates and signs into every ATS account. Where
     you already have an account with a different password — common on Workday —
     that sign-in fails and the job stalls. A login saved here is used on that
     site only. The key is the employer's site with Workday's wd1/wd3/… shard and
     myworkdaysite/myworkdayjobs differences folded, as the account record is. */
  const siteKey = (input) => {
    let h = String(input || '').trim().toLowerCase();
    try { if (/^https?:\/\//.test(h)) h = new URL(h).hostname; } catch (_) {}
    h = h.replace(/^www\./, '').replace(/\/.*$/, '');
    h = h.replace(/\.wd\d+\./, '.').replace(/\.myworkdaysite\.com$/, '.myworkdayjobs.com');
    return h;
  };
  async function renderLogins() {
    const list = $('loginList');
    while (list.firstChild) list.removeChild(list.firstChild);
    const logins = (await get('ua_ats_logins')) || {};
    const keys = Object.keys(logins).sort();
    if (!keys.length) {
      const p = document.createElement('p'); p.className = 'dlg-note'; p.textContent = 'No site logins saved — the shared account details are used everywhere.';
      list.appendChild(p); return;
    }
    for (const k of keys) {
      const row = document.createElement('div'); row.className = 'dlg-row';
      const q = document.createElement('div'); q.className = 'q'; q.textContent = k;
      const meta = document.createElement('div'); meta.className = 'meta'; meta.textContent = (logins[k].email || '') + ' · password saved';
      const del = document.createElement('button'); del.textContent = 'Remove';
      del.addEventListener('click', async () => {
        const all = (await get('ua_ats_logins')) || {}; delete all[k]; await set({ ua_ats_logins: all }); renderLogins();
      });
      row.append(q, meta, del); list.appendChild(row);
    }
  }
  $('btnLogins').addEventListener('click', async () => {
    await renderLogins();
    try { $('loginDlg').showModal(); } catch (_) { $('loginDlg').setAttribute('open', ''); }
  });
  $('loginAdd').addEventListener('click', async () => {
    const k = siteKey($('loginSite').value), email = $('loginEmail').value.trim(), pw = $('loginPass').value;
    if (!k || !/\./.test(k) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !pw) { log('Site login needs a site, a valid email and a password', 'err'); return; }
    const all = (await get('ua_ats_logins')) || {};
    all[k] = { email, password: pw, savedAt: Date.now() };
    await set({ ua_ats_logins: all });
    $('loginSite').value = ''; $('loginEmail').value = ''; $('loginPass').value = '';
    log(`Login saved for ${k}`, 'ok');
    renderLogins();
  });
  $('loginClose').addEventListener('click', () => $('loginDlg').close());

  $('diagDownload').addEventListener('click', downloadDiagnostics);
  $('diagClose').addEventListener('click', () => { try { $('diagDlg').close(); } catch (_) { $('diagDlg').removeAttribute('open'); } });
  $('diagCopy').addEventListener('click', () => {
    const text = $('diagBox').value || '';
    const ok = () => log('Diagnostics copied', 'ok');
    try { navigator.clipboard.writeText(text).then(ok, () => fallbackCopy(text, ok)); }
    catch (_) { fallbackCopy(text, ok); }
  });
  /* Clearing is offered because a record spanning several builds mixes bugs that
     are fixed with ones that are not, and the counts stop meaning anything. */
  $('diagClear').addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'UA_DIAG_CLEAR' }, () => {
      void chrome.runtime.lastError;
      $('diagBox').value = 'Record cleared. Run a batch, then open this again.';
      log('Diagnostics record cleared', 'ok');
    });
  });
  $('btnRetry').addEventListener('click', async () => {
    let n = 0;
    await mutateQ((q) => {
      // delete j.diagged: a retried job is a new outcome and must be counted again.
      for (const j of q) if (j.status === 'failed' || j.status === 'timeout') { j.status = 'pending'; j.error = null; j.startedAt = null; j.completedAt = null; delete j.diagged; n++; }
    });
    log(n ? `${n} failed job${n === 1 ? '' : 's'} back to pending` : 'No failed jobs', n ? 'ok' : '');
    if (n && running) cmd('kick');
  });
  $('btnClearDone').addEventListener('click', async () => {
    let removed = 0;
    await mutateQ((q) => {
      for (let i = q.length - 1; i >= 0; i--) if (q[i].status === 'done' || q[i].status === 'skipped') { q.splice(i, 1); removed++; }
    });
    log(`Cleared ${removed} finished job${removed === 1 ? '' : 's'}`);
  });
  $('btnClearAll').addEventListener('click', async () => {
    if (!queue.length) return;
    if (running && !confirm('A run is in progress. Stop it and delete all jobs?')) return;
    if (!running && !confirm(`Delete ALL ${queue.length} jobs?`)) return;
    if (running) await cmd('stop');
    await mutateQ((q) => q.splice(0, q.length));
    log('Queue cleared');
  });

  $('search').addEventListener('input', (e) => { view.search = e.target.value; render(); });
  $('statusFilter').addEventListener('change', (e) => { view.filter = e.target.value; render(); });
  $('stats').addEventListener('click', (e) => {
    const el = e.target.closest('[data-filter]');
    if (!el) return;
    view.filter = el.dataset.filter;
    $('statusFilter').value = view.filter === 'failed' ? 'failed' : view.filter;
    render();
  });
  $('conc').addEventListener('change', (e) => set({ [K.CONC]: parseInt(e.target.value, 10) || 3 }));
  for (const id of ['optSkip', 'optTailor', 'optConc', 'optTimeout', 'optStall', 'optHuman']) $(id).addEventListener('change', saveSettings);
  wireMailbox();

  $('tbody').addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.dataset.focus) {
      const tabId = parseInt(btn.dataset.focus, 10);
      try {
        chrome.tabs.update(tabId, { active: true }, (t) => {
          void chrome.runtime.lastError;
          if (t && t.windowId != null) chrome.windows.update(t.windowId, { focused: true }, () => void chrome.runtime.lastError);
        });
      } catch (_) {}
      return;
    }
    if (btn.dataset.del) {
      const id = btn.dataset.del;
      await mutateQ((q) => { const i = q.findIndex((x) => x.id === id); if (i >= 0) q.splice(i, 1); });
      if (running) cmd('kick');
    } else if (btn.dataset.retry) {
      const id = btn.dataset.retry;
      await mutateQ((q) => {
        const j = q.find((x) => x.id === id);
        if (j) { j.status = 'pending'; j.error = null; j.startedAt = null; j.completedAt = null; delete j.diagged; }
      });
      if (running) cmd('kick');
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    if (e.key === '/') { e.preventDefault(); $('search').focus(); }
    else if (e.key.toLowerCase() === 's' && !e.ctrlKey && !e.metaKey) cmd(running ? 'stop' : 'start');
    else if (e.key.toLowerCase() === 'p' && !e.ctrlKey && !e.metaKey && running) cmd(paused ? 'resume' : 'pause');
  });

  /* Live sync — job tabs, the service worker and the on-page sidebar all write
     these keys. */
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes[K.Q]) { queue = changes[K.Q].newValue || []; render(); }
    if (changes[K.HISTORY]) history = changes[K.HISTORY].newValue || [];
    if (changes[K.LOG]) renderLog();
    if (changes[K.ACTIVE] || changes[K.PAUSED]) {
      const on = changes[K.ACTIVE] ? !!changes[K.ACTIVE].newValue : running;
      const pz = changes[K.PAUSED] ? !!changes[K.PAUSED].newValue : paused;
      setRunning(on, pz);
      render();
    }
    if (changes[K.CONC] && changes[K.CONC].newValue) $('conc').value = String(changes[K.CONC].newValue);
  });

  // Keep "…s ago" honest without re-rendering constantly.
  setInterval(() => { if (queue.length) render(); }, 15000);

  /* ───────────────────── the one autofill switch ─────────────────────
     The same switch as the Autofill card in Jobright's sidebar (the worker
     owns it: "THE ONE AUTOFILL SWITCH" in ua-orchestrator.js). */
  const askSwitch = (msg) => new Promise((r) => { try { chrome.runtime.sendMessage(msg, (v) => { void chrome.runtime.lastError; r(v || null); }); } catch (_) { r(null); } });
  function paintSwitch(s) {
    const sw = $('swMaster');
    if (!sw) return;
    if (!s) { $('swState').textContent = '?'; sw.title = 'The extension did not answer. Reload it in chrome://extensions.'; return; }
    sw.setAttribute('aria-checked', s.on || s.running ? 'true' : 'false');
    sw.classList.toggle('running', !!s.running);
    $('swState').textContent = s.running ? 'RUN' : (s.on ? 'ON' : 'OFF');
    sw.title = s.running ? 'A run is applying. Switching off stops it: job tabs close and unfinished jobs go back into the queue.'
      : s.on ? 'Autofill is on: application pages are filled and submitted automatically.'
        : 'Autofill is off: nothing fills, clicks or submits.';
  }
  const refreshSwitch = async () => paintSwitch(await askSwitch({ type: 'UA_SWITCH', op: 'get' }));
  $('swMaster').addEventListener('click', async () => {
    const sw = $('swMaster');
    const live = sw.getAttribute('aria-checked') === 'true';
    sw.disabled = true;
    paintSwitch(await askSwitch({ type: 'UA_SWITCH', on: !live, source: 'queue manager' }));
    sw.disabled = false;
  });
  try { chrome.storage.onChanged.addListener((c, area) => { if (area === 'local' && ['ua_aa', 'ua_mgr_active', 'ua_qa'].some((k) => k in c)) refreshSwitch(); }); } catch (_) {}
  refreshSwitch();

  /* ─────────────────────────── boot ─────────────────────────── */
  (async () => {
    await loadQ();
    history = (await get(K.HISTORY)) || [];

    const conc = await get(K.CONC);
    if (conc) {
      const opt = [...$('conc').options].find((o) => o.value === String(conc));
      $('conc').value = opt ? String(conc) : '3';
    }
    const s = (await get(K.SETTINGS)) || {};
    $('optSkip').checked = s.skipApplied !== false;
    if (typeof s.concurrency === 'number') $('optConc').value = String(s.concurrency);
    $('optTailor').checked = s.tailor === true;
    $('optTimeout').value = String(Math.round((s.jobTimeoutMs || 180000) / 60000));
    $('optStall').value = String(Math.round((s.stallMs || 15000) / 1000));
    $('optHuman').value = String((s.humanGraceMs || 60000) / 60000);

    const state = await cmd('state');
    setRunning(state.active === true, state.paused === true);
    render();
    await renderLog();
    if (state.active === true) cmd('kick');   // service worker may have just woken up
  })();
})();

/* ── Mailbox (read-only) ───────────────────────────────────────────────────
   Several ATS put a hard stop mid-application: create an account, then click a
   link or type a code that has just been emailed. Connecting a mailbox lets the
   queue clear those unattended.

   What it can do is bounded in ua-mailbox.js, not here: read-only scope, only
   mail from the last few minutes, only from the employer being applied to, and a
   link is only ever followed when it points back at that same employer. */
/* v17.64: these functions sit outside the panel's own scope, where its helper `$`
   does not reach. The missing helper threw at wireMailbox(), which stopped the
   rest of the panel from starting: live updates and the first load of the
   queue. */
function $(id) { return document.getElementById(id); }   // a declaration: hoisted, so it exists when the panel calls wireMailbox()
function mailSend(msg) {
  return new Promise((res) => {
    try { chrome.runtime.sendMessage(msg, (r) => { void chrome.runtime.lastError; res(r || {}); }); }
    catch (_) { res({}); }
  });
}
async function refreshMailbox() {
  const s = await mailSend({ type: 'UA_MAIL_STATUS' });
  const state = $('mailState'), connect = $('mailConnect'), disconnect = $('mailDisconnect'), id = $('mailClientId');
  if (!state) return;
  if (s.enabled && s.address) {
    state.textContent = 'Mailbox: ' + s.address + ' (read-only)';
    if (connect) connect.style.display = 'none';
    if (disconnect) disconnect.style.display = '';
    if (id) id.style.display = 'none';
  } else {
    state.textContent = 'Mailbox: not connected';
    if (connect) connect.style.display = '';
    if (disconnect) disconnect.style.display = 'none';
    if (id) { id.style.display = ''; if (s.hasClientId && !id.value) id.placeholder = 'client ID saved'; }
  }
}
function wireMailbox() {
  const connect = $('mailConnect'), disconnect = $('mailDisconnect'), id = $('mailClientId'), state = $('mailState');
  if (connect) connect.addEventListener('click', async () => {
    state.textContent = 'Mailbox: opening Google sign-in…';
    const r = await mailSend({ type: 'UA_MAIL_CONNECT', clientId: id ? id.value.trim() : '' });
    if (!r.ok) {
      state.textContent = r.reason === 'no-client-id'
        ? 'Mailbox: paste your Google OAuth client ID first (see README → "Connecting one")'
        : 'Mailbox: sign-in failed (' + (r.reason || 'unknown') + ')';
    }
    await refreshMailbox();
  });
  if (disconnect) disconnect.addEventListener('click', async () => {
    await mailSend({ type: 'UA_MAIL_DISCONNECT' });
    await refreshMailbox();
  });
  refreshMailbox();
}
