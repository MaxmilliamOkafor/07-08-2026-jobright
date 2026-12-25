/* v17.95 — the Workday improvements brought over from Job Genie (live forms of
   Fidelity, Analog Devices, Citi and Salesforce, Dec 2026), and a guard that the
   shipped Workday engine is what workday-engine/ builds.
   Usage: node tests/v1795.test.js "<extension dir>" */
const fs = require('fs'), path = require('path'), os = require('os');
const EXT = process.argv[2];
const read = (f) => fs.readFileSync(path.join(EXT, f), 'utf8').replace(/\r\n/g, '\n');
const src = read('ua-enhancement.js'), eng = read('ua-wd-engine.js'), mail = read('ua-mailbox.js');
let pass = 0, fail = 0;
const eq = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) { pass++; console.log('  ok   ' + n); } else { fail++; console.log(`  FAIL ${n}\n       got  ${JSON.stringify(g)}\n       want ${JSON.stringify(w)}`); } };
const fnOf = (s, name) => { const m = new RegExp('^  (async )?function ' + name + '\\(', 'm').exec(s); if (!m) throw new Error('missing ' + name); return s.slice(m.index, s.indexOf('\n  }\n', m.index) + 4); };

// ── answers ─────────────────────────────────────────────────────────────────
const lines = src.split('\n');
const res = (src.match(/^  const [A-Z][A-Z0-9_]*_RE = \/.*\/[a-z]*;$/gm) || []).join('\n');
const at = lines.findIndex((l) => l.startsWith('  const LOC_COUNTRY_ALIASES = {'));
const loc = lines.slice(at, lines.findIndex((l, i) => i > at && l === '  };') + 1).join('\n') + '\n' + lines.find((l) => l.startsWith('  const LOC_EU = '));
const lib = (p, location) => new Function('_policyProfile', 'location', `${res}\n${loc}\n${require('./claims-lib.js')(src)}\n${fnOf(src, 'packKnockoutNo')}\nreturn { packKnockoutNo, pastJobAnswer, liveChoice, workedAt, workedAtThisSite };`)(p, location);
const P = { nationality: 'Irish', city: 'Lucan', county: 'Dublin', email: 'a.b@jobapply.test', work_experience: [
  { title: 'Engineer', company: 'Meta', location: 'Dublin, Ireland', is_current: true },
  { title: 'Analyst', company: 'Citi', location: 'Belfast, United Kingdom', start_date: '2019-05', end_date: '2021-03' }] };
const L = { hostname: 'citi.wd5.myworkdayjobs.com', pathname: '/en-US/2/job/Galway-Ireland/Head_R1/apply/applyManually' };
const e0 = (p, l) => lib(p, l).workedAtThisSite();
const a = lib(P, L), yn = (q) => a.packKnockoutNo(q.toLowerCase());
console.log('yes / no questions');
for (const [q, w] of [
  ['Are you less than 65 years old?*', 'yes'], ['Are you under the age of 65?', 'yes'], ['Are you 65 or older?', 'no'],
  ['Are you under 18 years of age?', 'no'], ['Are you 18 years of age or older?', 'yes'], ['Are you at least 18 years old?', 'yes'],
  ['Have you ever accepted an offer to work at Fidelity in any capacity (regular, intern, temp, consultant)?', 'no'],
  ['Have you ever accepted an offer to work at Meta?', 'yes'],
  ['Have you ever been employed by Citi?', 'yes'], ['Have you ever been employed by Citizens Bank?', 'no'],
  ['Do you have any commitments to another organization that might affect your employment with Analog Devices?', 'no'],
  ['Do you have an agreement with your current or a previous employer that might restrict your ability to work for us?', 'no'],
  ['To the best of your knowledge, are you a referral of a current Senior Commercial Person (SCP)(1)?', 'no'],
  ['Are you any of the following: US Citizen, Permanent resident of the United States (Green Card), or, Protected person under 8 USC 1324b(a)(3)?', 'no'],
]) eq(q.slice(0, 90), yn(q), w);
eq('...Yes for a US citizen', lib({ nationality: 'American' }, L).packKnockoutNo('are you any of the following: us citizen, permanent resident, or protected person under 8 usc 1324b(a)(3)?'), 'yes');
eq('a commitment you are asked to make is not one of these', yn('Are you willing to agree to a commitment that may affect your work schedule?'), null);
eq('"Do you have 18 years of experience?" is not an age question', yn('Do you have at least 18 years of experience?'), null);
eq('"Are you over 6 months into your current role?" likewise', yn('Are you over 10 months into your current role?'), null);

eq('"previously worked for us?" by the site\'s own name', [e0(P, L), e0(P, { hostname: 'nvidia.wd5.myworkdayjobs.com' }), e0(P, { hostname: 'citi.example.com' })], [true, false, false]);
console.log('a job you had there');
eq('its location, not where you live', a.pastJobAnswer('What was your work location?'), 'Belfast, United Kingdom');
eq('no job there: left empty', lib(P, { hostname: 'oracle.com', pathname: '/' }).pastJobAnswer('What was your work location?'), '');
eq('your old work email is not your email', a.pastJobAnswer('What was your work email?'), '');
eq('nor your manager\'s', a.pastJobAnswer("Manager's email address"), '');
eq('your own email is untouched', a.pastJobAnswer('Email Address*'), null);
eq('"Work email" on its own too', a.pastJobAnswer('Work email'), null);

console.log('lists');
const IMM = ['Stamp 4', 'Stamp 4 EU Fam', 'Irish / EEA / EU / UK Passport Holder', 'General Work Permit', 'None of the Above'];
eq('immigration permission: your passport', a.liveChoice('Which of the following best describes your existing immigration permission?*', IMM), IMM[2]);
eq('...nothing guessed for another nationality', lib({ nationality: 'Indian' }, L).liveChoice('Which of the following best describes your existing immigration permission?*', IMM), '');
const OFF = ['Yes I can meet this requirement for Galway', 'Yes I can meet this requirement for Dublin', 'I can not meet this requirement'];
const OQ = 'Please select which office location you are applying to and confirm you can meet this requirement.*';
eq('the office of this job', a.liveChoice(OQ, OFF), OFF[0]);
eq('...else the one near you', lib(P, { hostname: 'fmr.wd1.myworkdayjobs.com', pathname: '/x' }).liveChoice(OQ, OFF), OFF[1]);
eq('a plain question gets nothing from here', a.liveChoice('What is your highest level of education?', ['Bachelor', 'Master']), '');

// ── the engine ──────────────────────────────────────────────────────────────
console.log('the Workday engine');
const e = new Function('norm', `${eng.match(/^  var PLACE_RX = .*$/m)[0]}\n${eng.match(/^  var PAST_JOB_RX = .*$/m)[0]}\n${['foreignBoard', 'degreeLevel', 'pickDegreeCode', 'skillLimit', 'workedHere'].map((n) => fnOf(eng, n)).join('\n')}\nreturn { foreignBoard, pickDegreeCode, skillLimit, workedHere, PAST_JOB_RX };`)();
eq('a job board for Taiwan is not how you heard', e.foreignBoard('104 Job Board (Taiwan)', 'Ireland'), true);
eq('your own country\'s is fine', e.foreignBoard('Job Board (Ireland)', 'Ireland'), false);
eq('so are plain ones', ['Job Board', 'Job Board (Other)', 'LinkedIn', 'Company Website - Careers'].map((x) => e.foreignBoard(x, 'Ireland')), [false, false, false, false]);
eq('"previously worked for us?": Yes only where you did', [['citi.wd5.myworkdayjobs.com', ['Citi']], ['citi.wd5.myworkdayjobs.com', ['Citizens Bank', '']], ['nvidia.wd5.myworkdayjobs.com', ['Citi']], ['jpmc.fa.oraclecloud.com', ['jpmc']]].map(([h, c]) => e.workedHere(c, h)), [true, false, false, false]);
const CODES = ['AA', 'BA', 'BS', 'MA', 'MBA', 'MS', 'PhD', 'Other'];
eq('degree codes', ['MSc', 'Master of Science in Artificial Intelligence', 'Masters', 'BSc (Hons) Computer Science', 'Bachelor of Arts', 'Master of Business Administration', 'PhD', 'MEng'].map((d) => e.pickDegreeCode(CODES, d)),
  ['MS', 'MS', 'MS', 'BS', 'BA', 'MBA', 'PhD', null]);
eq('a list in words is not a list of codes', e.pickDegreeCode(["Bachelor's Degree", "Master's Degree", 'MBA'], 'MSc'), null);
eq('the page\'s skill limit', [e.skillLimit('Add up to 5 hard and/or soft skills'), e.skillLimit('Maximum of 10 skills'), e.skillLimit('Type to Add Skills')], [5, 10, 0]);
eq('a past-job label, and not "Email"', [e.PAST_JOB_RX.test('What was your work email?'), e.PAST_JOB_RX.test('Email Address'), e.PAST_JOB_RX.test('Preferred office location')], [true, false, false]);
eq('Job / Career / Work History is the work section, in both flows', [eng, src].map((s) => /work experience\|\(work\|job\|career\|employment\) history/.test(s)), [true, true]);
eq('Candidate Home goes back to this job, three times at most', /case "candidateHome": \{[\s\S]{0,700}n < 3\)[\s\S]{0,300}\/apply\/applyManually/.test(eng), true);
eq('"How did you hear" reads the list once and skips entries it does not have', /await promptOptions\(c\)/.test(eng) && /if \(!has\(path\d?\[0\]\)\) continue;/.test(eng), true);
eq('steps already on screen: no wait for an Apply button, and the wait counts as work (15s stall)', /applyTarget = \(ms\) => withBusy\([^\n]*\n\s*waitUntil\(\(\) => workdayApplicationReady\(\)/.test(src) && /await applyTarget\(8000\)/.test(src) && /await applyTarget\(6000\)/.test(src), true);
eq('Review waits for its summary', /same\d? < 4/.test(eng), true);

// ── the account and its emails ──────────────────────────────────────────────
console.log('Workday account and its emails');
const rx = (n) => { const m = new RegExp('  const ' + n + ' = \\/(.*)\\/i;').exec(src); return new RegExp(m[1], 'i'); };
eq('refused sign-in in other languages', ['Die eingegebene E-Mail-Adresse oder das Kennwort ist falsch.', "L'adresse e-mail ou le mot de passe est incorrect.", 'El correo electrónico o la contraseña son incorrectos.'].map((t) => rx('WD_REFUSED_X_RE').test(t)), [true, true, true]);
eq('...and "already exists"', ['Dieses Konto existiert bereits', 'Ce compte existe déjà', 'Esta cuenta ya existe'].map((t) => rx('WD_EXISTS_X_RE').test(t)), [true, true, true]);
eq('...which is not a refusal', rx('WD_REFUSED_X_RE').test('Dieses Konto existiert bereits'), false);
eq('a reset is looked for where Workday sends it from', /kind: 'reset', hosts: \[location\.hostname, 'myworkday\.com'\]/.test(src), true);
const m = new Function(`${mail.match(/^  const (wdTenant|RESET_LINK_RE) = .*$/gm).join('\n')}\n${['urlsIn', 'otherEmployer', 'pickLink', 'buildQuery'].map((n) => fnOf(mail, n)).join('\n')}\nreturn { pickLink, otherEmployer, buildQuery };`)();
const H = ['citi.wd5.myworkdayjobs.com', 'myworkday.com'];
const reset = 'https://citi.wd5.myworkdayjobs.com/2/passwordreset/abc123', act = 'https://citi.wd5.myworkdayjobs.com/2/activate/abc123';
eq('the query names Workday\'s sender', /from:myworkday\.com/.test(m.buildQuery({ hosts: H, kind: 'reset' })), true);
eq('a reset link for a reset', m.pickLink(`x ${reset}. y`, H, 'reset'), reset);
eq('never for a verification', m.pickLink(reset, H, ''), null);
eq('a verification link for a verification', m.pickLink(act, H, ''), act);
eq('never for a reset', m.pickLink(act, H, 'reset'), null);
const other = 'Your code is 482913 https://nvidia.wd5.myworkdayjobs.com/x/activate/abc';
eq('another employer\'s Workday mail is not used', [m.otherEmployer(other, H), m.pickLink(other, H, '')], [true, null]);
eq('an email with no Workday link is judged as before', m.otherEmployer('Your code is 482913', H), false);
eq('sites other than Workday are untouched', m.otherEmployer(other, ['boards.greenhouse.io']), false);

// ── the shipped engine is what the source builds ────────────────────────────
/* v17.71 to v17.91 were edited into ua-wd-engine.js only: the next `npm run build`
   would have undone them all. */
console.log('source and shipped engine');
const wd = path.resolve(__dirname, '../workday-engine');
let esbuild = null;
try { esbuild = require(path.join(wd, 'node_modules/esbuild')); } catch (_) {}
if (!esbuild) console.log('  skip esbuild not installed (cd workday-engine && npm install)');
else {
  const out = esbuild.buildSync({ absWorkingDir: wd, entryPoints: ['src/ua/entry.ts'], bundle: true, format: 'iife', target: 'chrome110', charset: 'utf8', legalComments: 'none', write: false }).outputFiles[0].text;
  // A name used without its import still builds: esbuild then renames the real one ("sel2") because the bare name is taken.
  const loose = [...out.matchAll(/^  (?:async )?(?:function|var|let|const|class) (\w+?)2\b/gm)].map((x) => x[1]).filter((n) => !new RegExp('^  (?:async )?(?:function|var|let|const|class) ' + n + '\\b', 'm').test(out))
    .filter((n) => out.split('\n').some((l) => new RegExp('(?<![\\w.$"\'`-])' + n + '\\(').test(l) && !/^\s*(\/\/|\*)/.test(l)));
  eq('every name it uses is imported', loose, []);
  eq('ua-wd-engine.js is built from workday-engine/', out.replace(/\r\n/g, '\n').trim() === eng.slice(eng.indexOf('\n') + 1).trim(), true);
}
console.log(`\n  v17.95: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
