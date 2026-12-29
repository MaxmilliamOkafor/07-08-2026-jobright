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
require('./home-lib.js')(enh);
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

  console.log('\nFin (Greenhouse) dropdowns');
  eq('the work-authorisation rule skips export control and second citizenship',
    /if \(EMBARGO_RE\.test\(q\) && [^\n]+\) return null;\n\s*if \(ADDL_CITIZENSHIP_RE\.test\(q\)\) return null;/.test(enh), true);
  eq('sentence options on a right-to-work dropdown: the "I can work here" one',
    /if \(workAuthorisationAnswer\(qFull\)\) \{\s*const wi = workAuthOptionIndex\(/.test(enh), true);
  eq('a country list for "Current Location" gets your country', /Current Location" as a list of countries/.test(enh), true);
  eq('"How did you hear": LinkedIn, then job board, social, other', /\[\/linkedin\/i, \/\^job \?boards\?/.test(enh), true);
  eq('"N/A" is kept as an option when it is the answer', /\(\/\^n\\\/\?a\$\/\.test\(want\)/.test(enh), true);
  {
    const c = {};
    vm.createContext(c);
    const a = enh.indexOf('    /* v17.85 — export-control follow-up:');
    const b = enh.indexOf('    if (/^\\s*(citizenship|nationality)', a);
    vm.runInContext('this.f = function (l, p) {' + enh.slice(a, b > a && b - a < 900 ? b : enh.indexOf('\n', enh.indexOf("return 'N/A';", a))) + '\n return ""; };', c);
    const L = 'us export control laws 2026 in which country did you obtain citizenship nationality or permanent residency first';
    eq('"which country … citizenship first" on the export-control form → N/A', c.f(L, {}), 'N/A');
    eq('…with a second nationality too: its note asks for N/A after a No (v18.02)', c.f(L, { second_nationality: 'France' }), 'N/A');
    eq('…asked anywhere else, with two: yours to say', c.f(L.replace('us export control laws 2026 ', ''), { nationality: 'Ireland', second_nationality: 'United States' }), '');
  }

  console.log('\nAshby / Teamtailor answers');
  {
    const c = { DEFAULTS: { country: 'Ireland' }, homeCity: globalThis.homeCity };
    vm.createContext(c);
    const a = enh.indexOf('  function placeAnswer(p) {');
    vm.runInContext(enh.slice(a, enh.indexOf('  function guessValue(label, p) {', a)) + '\nthis.f = placeAnswer;', c);
    eq('Dublin with state Dublin → "Dublin, Ireland"', c.f({ city: 'Dublin', state: 'Dublin', country: 'Ireland' }), 'Dublin, Ireland');
    eq('no country in the profile → your default country', c.f({ city: 'Dublin' }), 'Dublin, Ireland');
    eq('US keeps the state', c.f({ city: 'Austin', state: 'Texas', country: 'United States' }), 'Austin, Texas, United States');
    eq('no city → nothing', c.f({ country: 'Ireland' }), '');
  }
  eq('"where will you work from (payroll tax)" → your place', /where \(do\|will\|would\) you \(plan \(on\|to\) \)\?\(be \)\?work\(ing\)\? from\|payroll tax\/\.test\(l\)\) return placeAnswer\(p\);/.test(enh), true);
  eq('"Legal Name" is your full name', /\|\\blegal name\\b\/\.test\(l\) && !\/company\|last\|first\|user\/\.test\(l\)\)/.test(enh), true);
  {
    const RE = /^\s*(((legal|full|first|last|given|family|preferred)\s+)?name|e-?mail( address)?|(mobile |cell |tele)?phone( number)?|mobile)\s*\*?\s*$/i;
    eq('name / email / phone come from your profile before saved answers', enh.includes(RE.source.replace(/\\/g, '\\')) || /if \(\/\^\\s\*\(\(\(legal\|full/.test(enh), true);
    eq('…for "Phone", "Legal Name", "Email address"', ['Phone', 'Legal Name', 'Email address', 'Mobile phone'].map((x) => RE.test(x)), [true, true, true, true]);
    eq('…but not for a question about them', ['Can we text your phone?', 'Name of your previous manager'].map((x) => RE.test(x)), [false, false]);
  }
  eq('"Please elaborate on your experience …" gets a profile answer, not N/A', /\(elaborate\|describe\|tell us\|explain\|walk us through\|share\)[^\n]*\n[^\n]*\n\s*const topic = /.test(enh) && /const e = elaborateAnswer\(topic\.slice\(0, 140\), p\); if \(e\) return e;/.test(enh), true);
  eq('Dropzone uploads (Teamtailor) count as an attached CV', /for \(const z of deepAll\('\[class\*="dz-max-files-reached"\]/.test(enh), true);

  eq('the sentence-option rule stays off when options open with Yes / No (GitLab visa list)',
    /if \(!pick && qFull\.trim\(\) && !real\.some\(o => \/\^\\s\*\(yes\|no\)\\b\/i\.test\(comboText\(o\)\)\)\) \{/.test(enh), true);
  eq('"Where are you based (country and city)?" is answered before the plain city rule',
    enh.indexOf('"Where are you based (country and city)?"') > 0 && enh.indexOf('"Where are you based (country and city)?"') < enh.indexOf("if (!yn && /^city$|\\bcity\\b|current.?city/.test(l)) {"), true);
  eq('"Are you currently employed by (None of the above / …)?" → None of the above',
    /const none = opts\.find\(\(o\) => \/\^\\s\*\(none\( of \(the \)\?\(above\|these\)\)\?\|neither\|not applicable\)\\b\/i/.test(enh), true);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
