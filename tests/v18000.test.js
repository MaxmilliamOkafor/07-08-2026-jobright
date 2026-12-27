/* v18.00 — jobright.ai's Resume and Jobs pages were blank: an "Upgrade" button inside
   them had the whole page hidden with it. Only the button goes now; a paywall box in the
   sidebar (a shadow root) still goes whole.
   Usage: node tests/v18000.test.js "<extension dir>" */
const fs = require('fs'), path = require('path');
const { JSDOM } = require('jsdom');
const src = fs.readFileSync(path.join(process.argv[2], 'ua-enhancement.js'), 'utf8').replace(/\r\n/g, '\n');
const code = src.slice(src.indexOf('  const KILL_PHRASES = ['), src.indexOf('  function patchTextNodes(root) {'));
let pass = 0, fail = 0;
const ok = (n, v) => { if (v) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n); } };
const w = new JSDOM(`<main><div id="head"><span>RESUME</span><button id="u1"><span>Upgrade to Turbo: Get Hired Faster</span></button></div>
  <div id="panel"><p>You have 1 resume saved out of 5 available slots.</p><button id="add">Add Resume</button>
  <div>New Resume Diagnosis is here. <button id="u2">Upgrade now</button></div><div id="list">Maxmilliam_Okafor_CV</div></div>
  <div id="jobs"><a id="u3" href="/pricing"><b>Get Unlimited</b></a><div id="card">Data Analyst</div></div></main><div id="host"></div>`, { url: 'https://jobright.ai/jobs/resume' }).window;
const d = w.document, sh = d.getElementById('host').attachShadow({ mode: 'open' });
sh.innerHTML = '<div id="box"><p>Upgrade to Turbo to autofill answers with AI</p></div>';
const kill = new Function('window', 'document', 'location', code + '; return killPaywallElements;')(w, d, w.location);
kill(d); kill(sh);
const gone = (e) => { for (; e && e.style; e = e.parentElement) if (e.style.display === 'none') return true; return false; };
const $ = (id) => d.getElementById(id);
ok('the page heading stays', !gone($('head')));
ok('your saved CVs stay', !gone($('list')) && !gone($('add')));
ok('the jobs stay', !gone($('card')));
ok('the upgrade buttons go', gone($('u1')) && gone($('u2')) && gone($('u3')));
ok('a paywall box in the sidebar still goes whole', gone(sh.getElementById('box')));
console.log(`\n  v18.00: ${pass} passed, ${fail} failed`);
w.close(); process.exit(fail ? 1 : 0);
