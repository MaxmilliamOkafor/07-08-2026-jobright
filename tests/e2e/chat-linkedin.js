/* v17.93, in a real browser with the real extension:
     linkedin — a four-step Easy Apply (contact, resume, questions, review), start to finish;
     chat     — a recruiting chat: known questions answered from the profile, a claim
                nothing supports left for you.
   Usage: node tests/e2e/chat-linkedin.js linkedin|chat   (E2E_PORT to change the port) */
let chromium;
try { ({ chromium } = require('playwright')); } catch (_) { ({ chromium } = require(require('child_process').execSync('npm root -g').toString().trim() + '/playwright')); }
const fs = require('fs'), path = require('path'), os = require('os');
const EXT = path.resolve(process.env.EXT || path.join(__dirname, '../../AAAA - Jobright Autofill'));
const WHAT = process.argv[2] === 'chat' ? 'chat' : 'linkedin';
const URL_ = WHAT === 'chat' ? 'https://olivia.paradox.ai/co/Acme/Job' : 'https://www.linkedin.com/jobs/view/4512345678/';
process.env.E2E_PORT = process.env.E2E_PORT || '8443';
let pass = 0, fail = 0;
const sent = [];
const eq = (n, g, w) => { const a = JSON.stringify(g), b = JSON.stringify(w); if (a === b) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n + '\n       got  ' + a + '\n       want ' + b); } };
(async () => {
  process.env.FIXTURE = path.join(__dirname, WHAT === 'chat' ? 'chat.html' : 'linkedin-steps.html');
  require('./server.js');
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'ua-cl-')), {
    channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-proxy-server', '--ignore-certificate-errors',
      `--host-resolver-rules=MAP ${new URL(URL_).hostname} 127.0.0.1:${process.env.E2E_PORT}, MAP * ~NOTFOUND`],
  });
  let sw = ctx.serviceWorkers()[0]; if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 20000 });
  const ctl = await ctx.newPage();
  await ctl.goto(`chrome-extension://${new URL(sw.url()).host}/ua-queue.html`);
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF').toString('base64');
  const seed = () => ctl.evaluate((pdf) => new Promise((r) => chrome.storage.local.set({
    ua_profile: { first_name: 'Maxmilliam', last_name: 'Okafor', email: 'max.test@jobapply.test', phone: '+353 87 000 0000', city: 'Dublin', country: 'Ireland', years: '8', skills: 'Python, SQL', notice_period: '1 month' },
    ua_resume_data: { base64: 'data:application/pdf;base64,' + pdf, fileName: 'Maxmilliam_Okafor_CV.pdf', mimeType: 'application/pdf' },
    ua_sa_setup_done: Date.now(), ua_aa: true,
  }, r)), pdf);
  await seed(); await new Promise((r) => setTimeout(r, 3000)); await seed();
  const logs = [];
  let p;
  if (WHAT === 'chat') { p = await ctx.newPage(); p.on('console', (m) => logs.push(m.text().slice(0, 200))); await p.goto(URL_); } else {
    // LinkedIn is applied to from the queue, never while you are only browsing it.
    ctx.on('page', (g) => g.on('console', (m) => { logs.push(m.text().slice(0, 200)); const t = m.text(); if (/^E2E_SENT /.test(t)) sent.push(JSON.parse(t.slice(9))); }));
    const send = (m) => ctl.evaluate((m) => new Promise((r) => { chrome.runtime.sendMessage(m, r); setTimeout(() => r('timeout'), 4000); }), m);
    await send({ type: 'UA_MGR_CMD', cmd: 'add', url: URL_ }); await send({ type: 'UA_MGR_CMD', cmd: 'start' });
  }
  const until = Date.now() + 70000;
  if (WHAT === 'linkedin') {
    const job = () => ctl.evaluate(() => new Promise((r) => chrome.storage.local.get('ua_q', (d) => r(((d.ua_q || [])[0] || {}).status))));
    while (Date.now() < until && !/done|failed|timeout|skipped/.test(await job())) await ctl.waitForTimeout(1000);
    await ctl.waitForTimeout(3000);
    eq('sent once', sent.length, 1);
    eq('the queue records it as done', await job(), 'done');
    eq('every step has your answer', sent[0], { fn: 'Maxmilliam', ln: 'Okafor', ph: (sent[0] || {}).ph, resume: 'Maxmilliam_Okafor_CV.pdf', auth: 'Yes', spons: 'No', py: 'Yes', yrs: '8' });
    eq('the phone number is yours', /87\s?000\s?0000$/.test((sent[0] || {}).ph || ''), true);
  } else {
    while (Date.now() < until && Object.keys(await p.evaluate(() => window.__got)).length < 4) await p.waitForTimeout(1000);
    await p.waitForTimeout(9000);
    const g = await p.evaluate(() => window.__got);
    eq('right to work', g.auth, 'Yes'); eq('sponsorship', g.spons, 'No'); eq('years', g.years, '8');
    eq('a start date or notice is given', !!g.start, true);
    eq('"registered nurse" is left for you', 'nurse' in g, false);
  }
  console.log(`${WHAT}: ${pass} passed, ${fail} failed`);
  if (fail) console.log(logs.filter((l) => /\[UA/.test(l)).slice(-40).join('\n'));
  await ctx.close(); process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
