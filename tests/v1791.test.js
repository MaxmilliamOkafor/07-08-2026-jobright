/* v17.91 — Workday autopilot never waits for "Needs you" (21 Dec 2026, Max:
   "in general i dont need 'Workday autopilot · Needs you' just resume without
   needing my manual effort"). Every stop retries by itself (5 s .. 60 s, six
   times per page), a slow CV upload is retried and never flagged, open fields
   try Next before stopping, and a page that still fails ends the job so the
   queue moves on. Nothing is submitted with fields open.

   Usage: node tests/v1791.test.js "<ext dir>" */
'use strict';
const fs = require('fs'), path = require('path');
const EXT = process.argv[2] || path.resolve(__dirname, '../AAAA - Jobright Autofill');
const wd = fs.readFileSync(path.join(EXT, 'ua-wd-engine.js'), 'utf8');
let pass = 0, fail = 0;
const ok = (c, n) => { if (c) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n); } };
const slice = (a, b) => { const i = wd.indexOf(a); return i < 0 ? '' : wd.slice(i, wd.indexOf(b, i + a.length)); };

const loop = slice('async function loop(run)', 'async function holdForReview');
ok(/err instanceof NeedsHuman && \(run\.autoTries \|\| 0\) < AUTO_TRIES\.length/.test(loop), 'a stop first becomes a retry, not a pause');
ok(/run\.status = "retrying"/.test(loop) && /scheduleAutoRetry\(wait\)/.test(loop), '...that starts again by itself after a wait');
ok(loop.indexOf('notify("Workday autopilot needs you"') < 0, 'no "needs you" notification');
ok(/run\.autoTries = 0;/.test(loop), 'each new page gets its own retries');
ok(/Gave up after/.test(loop), 'when every retry fails the job ends and the queue moves on');

let tries = [];
try { const m = /var AUTO_TRIES = (\[[^\]]+\])/.exec(wd); tries = eval(m[1]); } catch (e) {}
ok(tries.length === 6 && tries[0] === 5000 && tries[5] === 60000, 'six retries, 5 s up to 60 s');
const sched = slice('function scheduleAutoRetry', 'async function holdForReview');
ok(/run\.status === "retrying" && !active/.test(sched) && /resumeRun\(true\)/.test(sched), 'the retry resumes only a run still waiting, and only once');
ok(/async function resumeRun\(auto = false\)[\s\S]{0,200}if \(!auto\) run\.autoTries = 0/.test(wd), 'your own Resume click starts the count again');
ok(/run\.status === "retrying"\) scheduleAutoRetry/.test(slice('async function autoResume', 'setOverlayHandlers')), 'a page reload during a wait picks the retry up');
ok(/clearTimeout\(autoRetryTimer\)/.test(slice('async function stopRun', 'async function autoResume')), 'Stop cancels a waiting retry');
ok(!/paused: "Needs you"/.test(wd) && /retrying: "Trying again by itself/.test(wd), 'the box no longer says "Needs you"');
ok(/run\.status === "running" \|\| run\.status === "retrying" \? '<button data-a="stop">/.test(wd), 'Stop shows while it waits to retry');

const up = slice('async function uploadDocuments', 'async function');
ok(up.indexOf('ctx.flag("Resume/CV"') < 0, 'the CV step never flags "Resume/CV" for you');
ok(/up = uploadedFileNames\(root2\)\.length > 0 \|\| uploadedFileNames\(\)\.length > 0 \|\| await uploadFile\(cvInput, cv\)/.test(up), 'a slow CV upload gets one more look and one more try');

const fan = slice('async function fillAndNext', 'async function waitForExternalDocs');
ok(/isSubmitButton\(b0\)\) throw new NeedsHuman/.test(fan), 'open fields on the Submit step: nothing is sent');
ok(/return await clickNext\(ctx\)/.test(fan) && fan.indexOf('return await clickNext') < fan.lastIndexOf('return clickNext'), 'open fields elsewhere: Next is tried first, Workday decides');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
