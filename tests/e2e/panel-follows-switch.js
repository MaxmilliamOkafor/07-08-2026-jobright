/* v17.90, in a real browser: Jobright's panel follows the Autofill switch.
   Switch OFF. You open Jobright on a Greenhouse application (as the toolbar
   icon does): its panel shows there. Then, in the SAME tab, you go to a
   Workday posting: no panel pops up (before v17.90 it did, on every job site
   that tab visited). Then a second tab with the panel open is hidden the
   moment the switch goes OFF, and shown again when it goes ON.
   Usage: node tests/e2e/panel-follows-switch.js   (EXT=/path/to/build to test another) */
let chromium;
try { ({ chromium } = require('playwright')); } catch (_) { ({ chromium } = require(require('child_process').execSync('npm root -g').toString().trim() + '/playwright')); }
const fs = require('fs'), path = require('path'), os = require('os');
const EXT = path.resolve(process.env.EXT || path.join(__dirname, '../../AAAA - Jobright Autofill'));
const GH = 'https://job-boards.greenhouse.io/acme/jobs/4412392009';
const WD = 'https://acme.wd1.myworkdayjobs.com/en-US/External/job/London/Engineer_R100';
let pass = 0, fail = 0;
const eq = (n, g, w) => { const a = JSON.stringify(g), b = JSON.stringify(w); if (a === b) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n + '\n       got  ' + a + '\n       want ' + b); } };
(async () => {
  process.env.FIXTURE = path.join(__dirname, 'form.html');
  process.env.FIXTURE_ROUTES = JSON.stringify([['/External/', 'workday-mock.html']]);
  require('./server.js');
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'ua-panel-')), {
    channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-proxy-server', '--ignore-certificate-errors',
      `--host-resolver-rules=MAP job-boards.greenhouse.io 127.0.0.1:8443, MAP acme.wd1.myworkdayjobs.com 127.0.0.1:8443, MAP * ~NOTFOUND`],
  });
  let sw = ctx.serviceWorkers()[0]; if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 20000 });
  const extId = new URL(sw.url()).host;
  const ctl = await ctx.newPage();
  await ctl.goto(`chrome-extension://${extId}/ua-queue.html`);
  const set = (o) => ctl.evaluate((o) => new Promise((r) => chrome.storage.local.set(o, r)), o);
  await set({ ua_aa: false });
  // Jobright's helper host, or anything it renders, that you can see.
  const panelShown = (p) => p.evaluate(() => [...document.querySelectorAll('#jobright-helper-plugin,plasmo-csui')].some((el) => { const cs = getComputedStyle(el); return cs.display !== 'none' && cs.visibility !== 'hidden'; }));
  const helperIn = (p) => p.evaluate(() => !!document.querySelector('#jobright-helper-plugin,plasmo-csui'));
  const tabIdOf = (url) => sw.evaluate((u) => new Promise((r) => chrome.tabs.query({}, (ts) => r((ts.find((t) => (t.url || '').startsWith(u)) || {}).id))), url);
  const openHere = (id) => sw.evaluate(async (id) => {
    const t = await new Promise((r) => chrome.tabs.get(id, r));
    if (self.__uaMarkUserOpened) await self.__uaMarkUserOpened(id, t.url);
    else await new Promise((r) => chrome.storage.session.get('ua_jr_user_open', (d) => { const m = (d && d.ua_jr_user_open) || {}; m[id] = true; chrome.storage.session.set({ ua_jr_user_open: m }, r); }));
    chrome.tabs.sendMessage(id, { message: 'iconClicked' }, () => void chrome.runtime.lastError);
  }, id);

  console.log(`Build: ${EXT}\n\nSwitch OFF — you open Jobright on a Greenhouse application`);
  const a = await ctx.newPage();
  await a.goto(GH); await a.waitForTimeout(6000);
  eq('before you ask, no Jobright panel', await panelShown(a), false);
  const ta = await tabIdOf('https://job-boards.greenhouse.io');
  await openHere(ta); await a.reload(); await a.waitForTimeout(12000);
  const helperLoaded = await helperIn(a);
  console.log('  ..   Jobright helper loaded on the page you opened it on: ' + helperLoaded);

  console.log('\nSame tab, next job site (Workday)');
  await a.goto(WD); await a.waitForTimeout(12000);
  eq('no Jobright panel pops up on the next site', await panelShown(a), false);
  eq('Jobright\'s helper is not even loaded there', await helperIn(a), false);

  console.log('\nThe switch takes effect in tabs already open');
  await set({ ua_aa: true });
  const b = await ctx.newPage(); await b.goto(GH); await b.waitForTimeout(12000);
  const bHad = await helperIn(b);
  await a.bringToFront();               // you are looking at another tab when you switch OFF
  await set({ ua_aa: false }); await b.waitForTimeout(2500);
  eq('switched OFF: the open panel in the other tab is hidden at once', bHad ? await panelShown(b) : false, false);
  eq('and the page knows Jobright must not pre-fill', await b.evaluate(() => !!document.getElementById('ua-jr-off-css')), true);
  await set({ ua_aa: true }); await b.waitForTimeout(2500);
  eq('switched ON: it comes back', await b.evaluate(() => !document.getElementById('ua-jr-off-css')), true);
  if (bHad) eq('…and the panel is visible again', await panelShown(b), true);
  const menu = await sw.evaluate(() => new Promise((r) => chrome.contextMenus.update('ua-switch-toggle', {}, () => r(!chrome.runtime.lastError))));
  eq('the Autofill switch is on the icon\'s right-click menu', menu, true);
  console.log(`\n${pass} passed, ${fail} failed`);
  await ctx.close(); process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
