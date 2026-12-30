#!/usr/bin/env bash
# Runs every check that can be run without a browser:
#   • JS syntax of everything we ship
#   • manifest.json validity + the automation hooks it must declare
#   • CSV/URL parsing in all three places it happens (they must agree)
#   • the service-worker queue engine, driven against a fake chrome.*
#
# Usage: tests/run.sh          (from the repo root)
set -u

cd "$(dirname "$0")/.."
EXT="AAAA - Jobright Autofill"
fails=0

step() { printf '\n\033[1m== %s\033[0m\n' "$1"; }
ok()   { printf '  ok   %s\n' "$1"; }
bad()  { printf '  FAIL %s\n' "$1"; fails=$((fails + 1)); }

step "JavaScript syntax"
for f in "$EXT"/ua-keepalive.js "$EXT"/ua-enhancement.js "$EXT"/ua-queue.js "$EXT"/ua-orchestrator.js "$EXT"/ua-page-hooks.js "$EXT"/ua-mailbox.js "$EXT"/ua-switch-gate.js "$EXT"/static/background/index.js "$EXT"/contents.d42e7fcf.js; do
  if node --check "$f" 2>/dev/null; then ok "$(basename "$f")"; else bad "$(basename "$f")"; fi
done

step "manifest.json"
node - "$EXT/manifest.json" <<'NODE'
const fs = require('fs'), path = require('path');
const p = process.argv[2], dir = path.dirname(p);
let m;
try { m = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { console.log('  FAIL parse: ' + e.message); process.exit(1); }
let bad = 0;
const ok = (n) => console.log('  ok   ' + n);
const no = (n) => { console.log('  FAIL ' + n); bad++; };

m.manifest_version === 3 ? ok('manifest v3') : no('manifest v3');
m.version ? ok('version ' + m.version) : no('version present');

// Every file the manifest points at must actually exist.
const refs = [];
for (const cs of m.content_scripts || []) refs.push(...(cs.js || []), ...(cs.css || []));
for (const w of m.web_accessible_resources || []) refs.push(...(w.resources || []));
if (m.background && m.background.service_worker) refs.push(m.background.service_worker);
if (m.side_panel && m.side_panel.default_path) refs.push(m.side_panel.default_path);
for (const i of Object.values(m.icons || {})) refs.push(i);
const missing = [...new Set(refs)].filter((r) => !fs.existsSync(path.join(dir, r)));
missing.length ? no('missing files: ' + missing.join(', ')) : ok('every referenced file exists');

// The automation layer's hooks.
const csJs = (m.content_scripts || []).flatMap((c) => c.js || []);
// MAIN-world hooks must be installed before any page script can call confirm().
const hooks = (m.content_scripts || []).find((c) => (c.js || []).includes('ua-page-hooks.js'));
hooks ? ok('ua-page-hooks declared') : no('ua-page-hooks.js content script missing');
hooks && hooks.world === 'MAIN' ? ok('ua-page-hooks runs in the MAIN world') : no('ua-page-hooks must set "world": "MAIN" or it cannot override the page\'s confirm()');
hooks && hooks.run_at === 'document_start' ? ok('ua-page-hooks runs at document_start') : no('ua-page-hooks must run at document_start');
csJs.filter((j) => j !== 'autofill-coordinator.js').indexOf('ua-enhancement.js') <= 2 ? ok('ua-enhancement runs early') : no('ua-enhancement must be an early content script');
(m.side_panel || {}).default_path === 'ua-queue.html' ? ok('side panel wired to the queue manager') : no('side_panel.default_path');
for (const perm of ['storage', 'tabs', 'scripting', 'sidePanel', 'alarms', 'contextMenus'])
  (m.permissions || []).includes(perm) ? ok('permission: ' + perm) : no('permission missing: ' + perm);

// The orchestrator is loaded by an appended importScripts, not by the manifest.
const sw = fs.readFileSync(path.join(dir, m.background.service_worker), 'utf8');
/importScripts\(["']\/ua-orchestrator\.js["']\)/.test(sw) ? ok('service worker imports the orchestrator') : no('service worker does not import ua-orchestrator.js');
fs.existsSync(path.join(dir, 'ua-orchestrator.js')) ? ok('ua-orchestrator.js present') : no('ua-orchestrator.js missing');
/* Same for the recorder. A Jobright patch that ships its own service worker
   REPLACES this file and takes the appended lines with it, and a recorder that
   silently stopped recording is worse than none — you would trust its silence. */
/importScripts\(["']\/ua-diagnostics\.js["']\)/.test(sw) ? ok('service worker imports the diagnostics recorder') : no('service worker does not import ua-diagnostics.js');
fs.existsSync(path.join(dir, 'ua-diagnostics.js')) ? ok('ua-diagnostics.js present') : no('ua-diagnostics.js missing');

process.exit(bad ? 1 : 0);
NODE
[ $? -eq 0 ] || fails=$((fails + 1))

step "Undeclared-function references"
node tests/references.test.js "$EXT/ua-enhancement.js" "$EXT/ua-queue.js" "$EXT/ua-orchestrator.js" "$EXT/ua-page-hooks.js" "$EXT/ua-diagnostics.js" || fails=$((fails + 1))

step "Automation gate (Fully Automated toggle)"
node tests/gate.test.js "$EXT/ua-enhancement.js" || fails=$((fails + 1))

step "Autofill field coverage (shadow DOM + frames)"
node tests/fill.test.js "$EXT/ua-enhancement.js" "$EXT/ua-orchestrator.js" "$EXT/manifest.json" || fails=$((fails + 1))

step "Submit detection + submission evidence"
node tests/submit.test.js "$EXT/ua-enhancement.js" || fails=$((fails + 1))

step "ATS detection + dialog policy"
node tests/ats.test.js "$EXT/ua-enhancement.js" "$EXT/ua-page-hooks.js" || fails=$((fails + 1))
node tests/beforeunload.test.js "$EXT/ua-page-hooks.js" || fails=$((fails + 1))
node tests/mailbox.test.js "$EXT/ua-mailbox.js" "$EXT/ua-enhancement.js" || fails=$((fails + 1))

step "CSV + URL parsing (content script)"
node tests/csv-parsers.test.js "$EXT/ua-enhancement.js" || fails=$((fails + 1))

step "CSV import (queue manager panel)"
node tests/queue-panel.test.js "$EXT/ua-queue.js" || fails=$((fails + 1))
node tests/diagnostics.test.js "$EXT/ua-diagnostics.js" || fails=$((fails + 1))

step "Background job tabs keep running (v17.60)"
node tests/keepalive.test.js "$EXT" || fails=$((fails + 1))

step "Fixes for the 9 Nov failures (v17.61)"
node tests/failures-1109.test.js "$EXT" || fails=$((fails + 1))

step "Fixes from the two 9 Nov logs (v17.62)"
node tests/v1762.test.js "$EXT" || fails=$((fails + 1))

step "The five jobs v17.62 left unfixed (v17.63)"
node tests/v1763.test.js "$EXT" || fails=$((fails + 1))

step "Fixes from the 11 Nov 14:46 log (v17.65)"
node tests/v1765.test.js "$EXT" || fails=$((fails + 1))

step "Ashby age, location and interviewing (v17.68)"
node tests/v1768.test.js "$EXT" || fails=$((fails + 1))
node tests/v1772.test.js "$EXT" || fails=$((fails + 1))

step "Workday: submitted pages, duplicate languages/websites, end before start (v17.70)"
node tests/v1770.test.js "$EXT" || fails=$((fails + 1))
node tests/v1771.test.js "$EXT" || fails=$((fails + 1))
node tests/v1780.test.js "$EXT" || fails=$((fails + 1))
node tests/v1781.test.js "$EXT" || fails=$((fails + 1))
node tests/v1782.test.js "$EXT" || fails=$((fails + 1))
node tests/v1783.test.js "$EXT" || fails=$((fails + 1))
node tests/v1785.test.js "$EXT" || fails=$((fails + 1))
node tests/v1786.test.js "$EXT" || fails=$((fails + 1))
node tests/v1787.test.js "$EXT" || fails=$((fails + 1))
node tests/v1788.test.js "$EXT" || fails=$((fails + 1))

step "v17.89 — a job ad cannot command Jobright's AI (hidden notes and commands left out)"
node tests/v1789.test.js "$EXT" || fails=$((fails + 1))

step "v17.90: Jobright's panel obeys the Autofill switch"
node tests/v1790.test.js "$EXT" || fails=$((fails + 1))
step "v17.91: Workday autopilot never waits for you (retries by itself, then moves on)"
node tests/v1791.test.js "$EXT" || fails=$((fails + 1))
node tests/v1792.test.js "$EXT" || fails=$((fails + 1))

step "v17.93: nothing private kept, no invented Yes, only the employer's codes"
node tests/v1793.test.js "$EXT" || fails=$((fails + 1))

step "Faults found on live forms (v17.94)"
node tests/v1794.test.js "$EXT" || fails=$((fails + 1))

step "Workday improvements from Job Genie; the engine matches its source (v17.95)"
node tests/v1795.test.js "$EXT" || fails=$((fails + 1))

step "Names and wording in the text written into forms (v17.96)"
node tests/v1796.test.js "$EXT" || fails=$((fails + 1))

step "Only a CV you chose yourself is kept as yours (v17.97)"
node tests/v1797.test.js "$EXT" || fails=$((fails + 1))

step "Your OptimHire and LazyApply profile edits are not answers (v17.98)"
node tests/v1798.test.js "$EXT" || fails=$((fails + 1))

step "Jobright's own pages are not hidden with their upgrade buttons (v18.00)"
node tests/v18000.test.js "$EXT" || fails=$((fails + 1))

step "The phone keeps its country, every required question counts, Job Genie's CV wins (v18.01)"
node tests/v18001.test.js "$EXT" || fails=$((fails + 1))

step "v18.02: two citizenships, and N/A on the export-control follow-up"
node tests/v18002.test.js "$EXT" || fails=$((fails + 1))

step "v18.05: location questions get the city, not the postal town"
node tests/v18005.test.js "$EXT" || fails=$((fails + 1))
node tests/v18007.test.js "$EXT" || fails=$((fails + 1))
node tests/v18008.test.js "$EXT" || fails=$((fails + 1))
node tests/v18009.test.js "$EXT" || fails=$((fails + 1))
node tests/v18010.test.js "$EXT" || fails=$((fails + 1))
node tests/v18011.test.js "$EXT" || fails=$((fails + 1))

step "A Workday click presses its own button"
node tests/v18012.test.js "$EXT" || fails=$((fails + 1))

step "Queue engine (service worker)"
node tests/orchestrator.test.js "$EXT/ua-orchestrator.js" || fails=$((fails + 1))

step "The one autofill switch (SpeedyApply told \"disabled\" while it is OFF)"
node tests/switch-gate.test.js "$EXT/ua-switch-gate.js" || fails=$((fails + 1))

step "SpeedyApply embedded (its files unchanged, its background kept to its own data)"
node tests/speedyapply-host.test.js "$EXT" || fails=$((fails + 1))

printf '\n'
if [ "$fails" -eq 0 ]; then printf '\033[32mAll checks passed.\033[0m\n'; else printf '\033[31m%s check group(s) failed.\033[0m\n' "$fails"; fi
exit $fails
