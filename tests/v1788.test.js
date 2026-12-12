/* v17.88 — Job Genie tailors first (11 Dec 2026, Max: "if Job Genie, LazyApply
   and Jobright are operating together it still waits for Job Genie tailoring
   to fully complete at 100%"). Job Genie marks the page with
   data-jobgenie-tailor="working|<time>" while it tailors and attaches the CV
   and cover letter; Jobright's Submit (general and Workday) waits for the
   mark to clear, and the wait is left out of the job's time limit.

   Usage: node tests/v1788.test.js "<ext dir>" */
'use strict';
const fs = require('fs'), path = require('path');
const EXT = process.argv[2] || path.resolve(__dirname, '../AAAA - Jobright Autofill');
const src = fs.readFileSync(path.join(EXT, 'ua-enhancement.js'), 'utf8');
const wd = fs.readFileSync(path.join(EXT, 'ua-wd-engine.js'), 'utf8');
const orch = fs.readFileSync(path.join(EXT, 'ua-orchestrator.js'), 'utf8');
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n); } };

// The helpers, run as they are in the file.
const start = src.indexOf('  const JG_FRESH_MS');
const end = src.indexOf('  function stalledFor()');
const block = src.slice(start, end);
const attrs = {};
const document = { documentElement: { getAttribute: (k) => attrs[k] || null } };
const logs = [], progress = [];
const x = {};
new Function('exports', 'document', 'LOG', 'noteProgress', 'globalThis', block +
  '\nexports.tailoring = jobGenieTailoring; exports.wait = waitForJobGenie; exports.waited = jgWaited;')(
  x, document, (m) => logs.push(m), (m) => progress.push(m), {});

(async () => {
  ok(!x.tailoring(), 'no Job Genie mark: nothing waits');
  attrs['data-jobgenie-tailor'] = 'done|' + Date.now();
  ok(!x.tailoring(), 'mark says done: nothing waits');
  attrs['data-jobgenie-tailor'] = 'working|' + (Date.now() - 200000);
  ok(!x.tailoring(), 'a mark Job Genie stopped refreshing (over 100 s old) is not believed');
  ok(!(await x.wait()), '...and Submit does not wait for it');
  attrs['data-jobgenie-tailor'] = 'working|' + Date.now();
  ok(x.tailoring(), 'fresh working mark: Job Genie is tailoring');
  const t0 = Date.now();
  setTimeout(() => { attrs['data-jobgenie-tailor'] = 'done|' + Date.now(); }, 1200);
  const waited = await x.wait();
  const took = Date.now() - t0;
  ok(waited && took >= 1200, 'Submit waits until the tailoring is finished (' + took + ' ms)');
  ok(took >= 2600, '...then gives the attach a moment to settle on the form');
  ok(progress.some((p) => /waiting for Job Genie/.test(p)), 'the wait counts as work, not a stall');
  ok(x.waited() >= 2600, 'the wait is recorded so it is left out of the job time limit');
  ok(logs.some((l) => /finished tailoring/.test(l)), 'the log says when tailoring finished');

  // Wiring.
  const impl = src.slice(src.indexOf('async function autoSubmitOrNext__impl'), src.indexOf('async function autoSubmitOrNext(...a)'));
  ok(impl.indexOf('waitForJobGenie()') > 0 && impl.indexOf('waitForJobGenie()') < impl.indexOf("LOG('Clicking submit:'"), 'the general Submit waits for Job Genie before any click');
  ok(/function jobTimeLeft[\s\S]{0,200}jgWaited\(\)/.test(src) && /function jobTimeoutExtension[\s\S]{0,200}jgWaited\(\)/.test(src), 'the tab\'s own time limit leaves the wait out');
  ok(/jgWaitMs: jgWaited\(\)/.test(src) && /j\.jgWaitMs = /.test(orch) && /const ran = Date\.now\(\) - \(j\.startedAt \|\| 0\) - \(j\.jgWaitMs \|\| 0\)/.test(orch), 'the queue watchdog leaves the wait out too');
  const sub = wd.slice(wd.indexOf('async function submitApplication'), wd.indexOf('async function markSubmitted'));
  ok(sub.indexOf('__uaJgWait') > 0 && sub.indexOf('__uaJgWait') < sub.indexOf('humanClick(btn)'), 'the Workday Submit waits for Job Genie too');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
