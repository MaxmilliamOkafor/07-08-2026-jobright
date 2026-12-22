/* v17.92: SpeedyApply (built into Jobright) never presses Submit on a form a
   LazyApply run is filling. In Max's 21 Dec LazyApply run, 49 Ashby,
   Greenhouse and Lever forms got a Submit press 1.5-6 s after they opened,
   before LazyApply had finished them. SpeedyApply's Auto Submit fills an Ashby
   form, waits 2 s and clicks Submit; Jobright's turn-taking file only stood
   back once LazyApply's "Automation In Progress" panel was on screen, which
   can come later than that. LazyApply marks its run tab from the first moment
   (html[data-lazyapply-run] = time); the turn-taking file now reads it.
   Usage: node tests/v1792.test.js "<extension folder>" */
const fs = require('fs');
const path = require('path');
let JSDOM;
try { ({ JSDOM } = require('jsdom')); } catch (e) { console.log('  skip v1792: jsdom not installed'); process.exit(0); }
const SRC = fs.readFileSync(path.join(process.argv[2], 'autofill-coordinator.js'), 'utf8');
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ok   ' + m); } else { fail++; console.log('  FAIL ' + m); } };
const FORM = '<form><input id="name" required><button type="button" class="ashby-application-form-submit-button">Submit Application</button></form>';
function page(mark) {
  const dom = new JSDOM('<!doctype html><html><body>' + FORM + '</body></html>', { url: 'https://jobs.ashbyhq.com/alan/x/application', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  // jsdom has no innerText; Chrome's is the visible text.
  Object.defineProperty(w.HTMLElement.prototype, 'innerText', { get() { return this.textContent; }, configurable: true });
  if (mark !== undefined) w.document.documentElement.setAttribute('data-lazyapply-run', String(mark));
  w.chrome = { runtime: { getManifest: () => ({ name: 'Jobright Autofill' }), id: 'jr', onMessage: { addListener() {} }, sendMessage() {} },
    storage: { local: { get: (k, cb) => { cb && cb({}); return Promise.resolve({}); }, set() {} }, onChanged: { addListener() {} } } };
  w.eval(SRC);
  let presses = 0;
  const btn = w.document.querySelector('button');
  btn.addEventListener('click', () => presses++);
  return { w, btn, presses: () => presses };
}
// SpeedyApply's own press: J(sel) -> el.click()
let p = page(Date.now());
p.btn.click();
ok(p.presses() === 0, 'LazyApply run marked on the page: SpeedyApply\'s Submit press is held (' + p.presses() + ')');
p.w.document.getElementById('name').value = 'Maxmilliam';
ok(p.w.document.getElementById('name').value === '', '…and it does not type into the form LazyApply is filling');
p.w.close();
p = page(0);
p.btn.click();
ok(p.presses() === 1, 'LazyApply run over ("0"): Submit goes through (' + p.presses() + ')');
p.w.close();
p = page(Date.now() - 10 * 60 * 1000);
p.btn.click();
ok(p.presses() === 1, 'a marker older than 2 minutes is stale: Submit goes through');
p.w.close();
p = page(undefined);
p.btn.click();
ok(p.presses() === 1, 'no LazyApply on the page: Submit goes through as before');
p.w.close();
// OptimHire applying in this tab (html[data-oh-run], refreshed every 3 s): hold too.
function pageAttr(name, val) {
  const dom = new JSDOM('<!doctype html><html><body>' + FORM + '</body></html>', { url: 'https://jobs.ashbyhq.com/alan/x/application', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  Object.defineProperty(w.HTMLElement.prototype, 'innerText', { get() { return this.textContent; }, configurable: true });
  if (val !== undefined) w.document.documentElement.setAttribute(name, String(val));
  w.chrome = { runtime: { getManifest: () => ({ name: 'Jobright Autofill' }), id: 'jr', onMessage: { addListener() {} }, sendMessage() {} },
    storage: { local: { get: (k, cb) => { cb && cb({}); return Promise.resolve({}); }, set() {} }, onChanged: { addListener() {} } } };
  w.eval(SRC);
  let n = 0; const b = w.document.querySelector('button'); b.addEventListener('click', () => n++);
  b.click(); w.close(); return n;
}
ok(pageAttr('data-oh-run', Date.now()) === 0, 'OptimHire applying in this tab: Submit press held');
ok(pageAttr('data-oh-run', Date.now() - 60000) === 1, 'OptimHire marker a minute old (run over): Submit goes through');
// Jobright's own engine check (ua-enhancement.js foreignRunActive) reads both markers.
const UAE = fs.readFileSync(path.join(process.argv[2], 'ua-enhancement.js'), 'utf8');
const m = UAE.match(/function foreignRunActive\(\) \{[\s\S]*?\n  \}\n/);
function fra(attrs) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
  for (const k in attrs) dom.window.document.documentElement.setAttribute(k, String(attrs[k]));
  dom.window.eval('var foreignAt = 0, foreignSeen = false;' + (m ? m[0] : 'function foreignRunActive(){return false}') + ';window.__r = foreignRunActive();');
  return dom.window.__r;
}
ok(fra({ 'data-lazyapply-run': Date.now() }) === true, "Jobright's engine stands back on a LazyApply run tab");
ok(fra({ 'data-oh-run': Date.now() }) === true, "Jobright's engine stands back on an OptimHire run tab");
ok(fra({ 'data-lazyapply-run': 0 }) === false, '…and not once LazyApply has finished ("0")');
ok(fra({}) === false, '…and not on a page with no other tool');
console.log('  v1792: ' + pass + ' ok, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
