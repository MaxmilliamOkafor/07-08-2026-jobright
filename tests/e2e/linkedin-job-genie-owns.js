/* v17.90, in a real browser: on LinkedIn Easy Apply, Jobright stays out of the
   dialog while Job Genie's Easy Apply driver is on (the page carries
   data-jg-linkedin="on"). Two drivers pressing Next/Submit in one dialog skip
   steps and can send a half-filled application.
   Control: the same page without the mark — Jobright does act there, so the
   check can see it act.  Usage: node tests/e2e/linkedin-job-genie-owns.js */
let chromium;
try { ({ chromium } = require('playwright')); } catch (_) { ({ chromium } = require(require('child_process').execSync('npm root -g').toString().trim() + '/playwright')); }
const fs = require('fs'), path = require('path'), os = require('os');
const EXT = path.resolve(process.env.EXT || path.join(__dirname, '../../AAAA - Jobright Autofill'));
const LI = 'https://www.linkedin.com/jobs/view/4512345678/';
let pass = 0, fail = 0;
const eq = (n, g, w) => { const a = JSON.stringify(g), b = JSON.stringify(w); if (a === b) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n + '\n       got  ' + a + '\n       want ' + b); } };
(async () => {
  process.env.FIXTURE = path.join(__dirname, 'linkedin-easy-apply.html');
  require('./server.js');
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'ua-li-')), {
    channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-proxy-server', '--ignore-certificate-errors',
      `--host-resolver-rules=MAP www.linkedin.com 127.0.0.1:8443, MAP * ~NOTFOUND`],
  });
  let sw = ctx.serviceWorkers()[0]; if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 20000 });
  const extId = new URL(sw.url()).host;
  const ctl = await ctx.newPage();
  await ctl.goto(`chrome-extension://${extId}/ua-queue.html`);
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF').toString('base64');
  const seed = () => ctl.evaluate((pdf) => new Promise((r) => chrome.storage.local.set({
    ua_profile: { first_name: 'Maxmilliam', last_name: 'Okafor', email: 'max.test@example.com', phone: '+353 87 000 0000', city: 'Dublin', country: 'Ireland' },
    ua_resume_data: { base64: 'data:application/pdf;base64,' + pdf, fileName: 'Maxmilliam_Okafor_CV.pdf', mimeType: 'application/pdf' },
    ua_sa_setup_done: Date.now(), ua_aa: true,
  }, r)), pdf);
  await seed(); await new Promise((r) => setTimeout(r, 3000)); await seed();
  const acts = (p) => p.evaluate(() => window.__acts.slice());
  const bySubmit = (a) => a.filter((x) => /click:(next|submit|ea)|fill:|change:/.test(x));

  console.log(`Build: ${EXT}\n\nControl: LinkedIn Easy Apply, Job Genie NOT driving, Jobright switch ON`);
  const c = await ctx.newPage();
  await c.goto(LI); await c.waitForTimeout(25000);
  const ca = await acts(c);
  console.log('  ..   Jobright did: ' + JSON.stringify(ca));
  const controlActed = bySubmit(ca).length > 0;
  if (!controlActed) console.log('  ..   (Jobright did not act on the control page either: the check below proves less)');

  console.log('\nJob Genie driving Easy Apply on this page (data-jg-linkedin="on"), Jobright switch ON');
  const p = await ctx.newPage();
  await p.goto(LI + '?jg=1'); await p.waitForTimeout(25000);
  const pa = await acts(p);
  eq('Jobright pressed nothing and filled nothing in the dialog', bySubmit(pa), []);
  eq('the mark is still Job Genie\'s', await p.evaluate(() => document.documentElement.getAttribute('data-jg-linkedin')), 'on');
  console.log(`\n${pass} passed, ${fail} failed` + (controlActed ? '' : '  (control did not act)'));
  await ctx.close(); process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
