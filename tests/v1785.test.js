/* v17.85 — Workable's job board.
   jobs.workable.com/view/<id> led to "Create an account or log in" (an email-only
   wall). The Workable filler pressed its button, that press counted as submitting
   the application, and the job was marked done with nothing sent.
   1. A board link is sent to the company's own form on apply.workable.com.
   2. An email-only sign-in page is never counted as a submission.
   3. With no company form the job is skipped with the reason.

   Usage: node tests/v1785.test.js "<extension dir>" */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const EXT = process.argv[2];
const enh = fs.readFileSync(path.join(EXT, 'ua-enhancement.js'), 'utf8');
const orch = fs.readFileSync(path.join(EXT, 'ua-orchestrator.js'), 'utf8');
let pass = 0, fail = 0;
const eq = (name, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + '\n       got  ' + g + '\n       want ' + w); }
};

/* ── the lookup, against a fake Workable ── */
function resolver(routes) {
  const a = orch.indexOf('    const _uaWkCache');
  const b = orch.indexOf('    chrome.runtime.onMessage.addListener((msg, sender, sendResponse)', a);
  const calls = [];
  const fetch = async (u) => {
    calls.push(u);
    if (!(u in routes)) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(routes[u])) };
  };
  const f = new Function('fetch', orch.slice(a, b) + '; return uaResolveWorkable;')(fetch);
  return { f, calls };
}
const BOARD = 'https://jobs.workable.com/api/v1/jobs/';
const ACCT = 'https://apply.workable.com/api/v1/widget/accounts/';
const civicJob = { title: 'Structural Design Engineer Dublin', location: { city: 'Dublin' }, linkoutUrl: null,
  company: { title: 'Civic', website: 'https://www.team-civic.com/', url: 'https://jobs.workable.com/company/x/jobs-at-civic' } };
const civicAcct = { name: 'Civic', jobs: [
  { title: 'Structural Design Engineer Dublin', shortcode: 'D2E7077690', city: 'Dublin' },
  { title: 'Structural Design Engineer Leeds', shortcode: 'C24FFA8076', city: 'Leeds' },
  { title: 'Civil Design Engineer', shortcode: '82C0A8FA20', city: 'Leeds' },
  { title: 'Civil Design Engineer', shortcode: '29E231AEC0', city: 'Dublin' },
] };

(async () => {
  console.log('board link → company form');
  {
    const { f } = resolver({ [BOARD + 'aaaaaaaaaa']: civicJob, [ACCT + 'civic']: civicAcct });
    eq('exact title on the company page → its form', await f('aaaaaaaaaa'), { url: 'https://apply.workable.com/j/D2E7077690/apply', why: '' });
  }
  {
    const job = { ...civicJob, title: 'Civil Design Engineer' };
    const { f } = resolver({ [BOARD + 'bbbbbbbbbb']: job, [ACCT + 'civic']: civicAcct });
    eq('same title in two cities → the job\'s city decides', (await f('bbbbbbbbbb')).url, 'https://apply.workable.com/j/29E231AEC0/apply');
  }
  {
    const job = { ...civicJob, title: 'Civil Design Engineer', location: { city: 'Cork' } };
    const { f } = resolver({ [BOARD + 'cccccccccc']: job, [ACCT + 'civic']: civicAcct });
    eq('…and no city match → no guess', (await f('cccccccccc')).url, '');
  }
  {
    const job = { ...civicJob, title: 'Data Engineer' };
    const { f } = resolver({ [BOARD + 'dddddddddd']: job, [ACCT + 'civic']: civicAcct });
    eq('title not on the company page → no url', (await f('dddddddddd')).url, '');
  }
  {
    const { f } = resolver({ [BOARD + 'eeeeeeeeee']: civicJob, [ACCT + 'civic']: { name: 'Civic Ltd', jobs: civicAcct.jobs } });
    eq('a page with another company name is not used', (await f('eeeeeeeeee')).url, '');
  }
  {
    const { f } = resolver({ [BOARD + 'ffffffffff']: civicJob, [ACCT + 'civic']: { name: 'Civic', jobs: [] }, [ACCT + 'team-civic']: civicAcct });
    eq('an empty page with the name → the next candidate (website name) is tried', (await f('ffffffffff')).url, 'https://apply.workable.com/j/D2E7077690/apply');
  }
  {
    const { f } = resolver({ [BOARD + 'gggggggggg']: civicJob, [ACCT + 'civic']: { name: 'Civic', jobs: [] } });
    eq('board-only job → no url, says why', await f('gggggggggg'), { url: '', why: "the job is only on Workable's job board" });
  }
  {
    const { f, calls } = resolver({});
    eq('board lookup fails → no url', (await f('hhhhhhhhhh')).url, '');
    eq('a bad id is never fetched', [(await f('../x')).url, calls.filter((u) => u.includes('../x')).length], ['', 0]);
  }
  {
    const { f, calls } = resolver({ [BOARD + 'iiiiiiiiii']: civicJob, [ACCT + 'civic']: civicAcct });
    await f('iiiiiiiiii'); const n = calls.length; await f('iiiiiiiiii');
    eq('answers are cached per job', calls.length, n);
  }

  console.log('\nthe content script');
  {
    const c = {};
    vm.createContext(c);
    const a = enh.indexOf('  function workableBoardViewId(href) {');
    vm.runInContext(enh.slice(a, enh.indexOf('  async function workableBoardRedirect()', a)) + '\nthis.v = workableBoardViewId;', c);
    eq('a board job link → its id', c.v('https://jobs.workable.com/view/1oEPCRhf1TiXsYcGzp9nRv/hybrid-structural'), '1oEPCRhf1TiXsYcGzp9nRv');
    eq('the company form is not a board link', c.v('https://apply.workable.com/j/D2E7077690/apply'), '');
    eq('the board sign-in page is not a job link', c.v('https://jobs.workable.com/login'), '');
  }
  {
    // onAuthWallOnly + confirmSubmitted with the page stubbed.
    const a = enh.indexOf('  function onAuthWallOnly() {');
    const b = enh.indexOf('  function markSubmitAttempt() {', a);
    const ca = enh.indexOf('  function confirmSubmitted() {');
    const cb = enh.indexOf('  /* HARD evidence', ca);
    const page = { pw: false, auth: false, form: false };
    const c = {
      isWorkday: () => false, workdayOnAccountWall: () => false, isVisible: () => true,
      deepAll: () => (page.pw ? [{}] : []), hasApplicationForm: () => page.form, looksLikeAuthPage: () => page.auth,
      hardSuccessSignal: () => false, submitAttempted: () => true, softSuccessSignal: () => false,
      submitAttemptAge: () => 60000, SUBMIT_GRACE_MS: 8000, pageHasValidationError: () => false,
    };
    vm.createContext(c);
    vm.runInContext(enh.slice(a, b) + enh.slice(ca, cb) + '\nthis.wall = onAuthWallOnly; this.sent = confirmSubmitted;', c);
    page.auth = true;
    eq('email-only sign-in page (Workable board) → an account wall', c.wall(), true);
    eq('…so a press there is never "submitted"', c.sent(), false);
    page.auth = false; page.pw = true;
    eq('password wall → still an account wall', c.wall(), true);
    page.pw = false;
    eq('form gone after a real submit → still confirmed', c.sent(), true);
  }
  eq('the managed job goes to the company form before pressing Apply',
    /alreadyApplied\(c\.url\)\) return void await finalize\('skipped', 'Already applied'\);\s*\/\/[^\n]*\n\s*if \(await workableBoardRedirect\(\)\) return;\s*if \(onWorkableBoardWall\(\)\) return void await finalize\('skipped', WK_BOARD_WALL\);\s*await openApplicationForm\(\);/.test(enh), true);
  eq('the Workable filler does not fill the board sign-in page',
    /async function workableAutomation\(\) \{\s*if \(_authDeadEnd\) return;\s*if \(await workableBoardRedirect\(\)\) return;\s*if \(onWorkableBoardWall\(\)\) \{\s*_authDeadEnd = WK_BOARD_WALL; _authSkip = true;/.test(enh), true);
  eq('no account is created on the board sign-in page',
    /if \(isWorkday\(\)\) return false;\s*\/\/ v17\.85[^\n]*\n\s*if \(onWorkableBoardWall\(\)\) \{/.test(enh), true);
  eq('the worker answers the lookup only for this extension\'s tabs',
    /if \(msg\.type === 'UA_WORKABLE_RESOLVE'\) \{\s*if \(!sender \|\| sender\.id !== chrome\.runtime\.id \|\| !sender\.tab\) return;/.test(orch), true);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
