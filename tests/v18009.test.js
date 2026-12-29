/* v18.09 — Real Chemistry on Greenhouse (29 Dec 2026): "If you were referred…" is left blank unless your
   profile names someone (it went out as "LinkedIn"), and the cover letter never goes into the CV's own
   "Enter manually" box. Usage: node tests/v18009.test.js "<extension dir>" */
const fs = require('fs'), path = require('path');
const EXT = process.argv[2] || path.resolve(__dirname, '../AAAA - Jobright Autofill');
const src = fs.readFileSync(path.join(EXT, 'ua-enhancement.js'), 'utf8').replace(/\r\n/g, '\n');
let pass = 0, fail = 0;
const eq = (n, a, b) => { if (a === b) { pass++; console.log('  ok   ' + n); } else { fail++; console.log(`  FAIL ${n}: ${JSON.stringify(a)}`); } };
const lines = src.split('\n');
const body = (n) => { const a = lines.findIndex((l) => l.startsWith('  function ' + n + '(')); return a < 0 ? '' : lines.slice(a, lines.findIndex((l, i) => i > a && l === '  }') + 1).join('\n'); };

// Every rule of guessValue that speaks of a referral, in the order the page meets them.
const g = body('guessValue').split('\n');
const rules = [];
g.forEach((l, i) => { if (/^    if \(.*refer/.test(l) && !/linkedin_profile_url/.test(l)) rules.push(/return/.test(l) ? l : l + '\n' + g[i + 1]); });
const who = new Function('l', 'p', 'const DEFAULTS = { howHeard: "LinkedIn" };\n' + rules.join('\n') + '\nreturn "NO RULE";');
const Q = 'if you were referred by a current employee or client, please include their name';
eq('nobody named: left blank', who(Q, {}), '');
eq('a name in the profile is used', who(Q, { referral_name: 'Sam Lee' }), 'Sam Lee');
eq('"If someone referred you, who?" too', who('if someone referred you, who was it', {}), '');
eq('"Were you referred?" is still No', who('were you referred by anyone', {}), 'No');
eq('"If you require sponsorship" is not a referral', who('if you require sponsorship, please specify', {}), 'NO RULE');

// A school's years.
const yb = new Function(body('wdEducationEntries') + body('schoolYearBox') + '\nreturn schoolYearBox;')();
const ED = { education: [{ school: 'Sample College', start_date: '2020-09-01', end_date: '2021-09-01' }, { school: 'Example University', end_date: 'June 2020' }] };
eq('start year of the first school', yb({ id: 'start-year--0' }, ED), '2020');
eq('end year of the second', yb({ id: 'end-year--1' }, ED), '2020');
eq('a year the profile does not hold is left blank', yb({ id: 'start-year--1' }, ED), '');
eq('no school: blank', yb({ id: 'end-year--0' }, {}), '');
eq('another box is not touched', yb({ id: 'salary' }, ED), null);
const dates = new Function('l', 'p', g.filter((l) => /start\.\?date\|begin|\^to\$\|end/.test(l)).join('\n') + '\nreturn "NO RULE";');
eq('a start date nobody gave is not made up', dates('start date', {}), '');
eq('an end date neither', dates('end date', {}), '');
eq('the profile\'s start date', dates('start date', { work_start_year: 2023 }), '01/2023');
eq('a year box gets the year', dates('start date year', { work_start_year: 2023 }), '2023');

// Veteran status, disability and ethnicity: declined unless the profile says.
const D = new Function(src.slice(src.indexOf('  const DEFAULTS = {'), src.indexOf('};', src.indexOf('  const DEFAULTS = {')) + 2) + '\nreturn DEFAULTS;')();
for (const k of ['veteran', 'disability', 'ethnicity', 'race']) eq(k + ' is declined by default', D[k], 'Prefer not to say');
eq('no stored answer claims it either', /response: '(I am not a protected veteran|I do not have a disability)'/.test(src), false);
eq('the answers stored before are corrected', ['hispanic|latino', 'disability|status', 'status|veteran', 'protected|veteran'].every((x) => src.includes('{"sig": "' + x + '"')) && !src.includes("'1.5.6'"), true);

// "I don't wish to answer" on a list is a way of not answering; a list the first press shut is opened again.
const dec = new Function(body('isDeclineOption') + '\nreturn isDeclineOption;')();
eq('"I don\'t wish to answer" declines', dec("I don't wish to answer"), true);
const cc = body('commitCustomDropdown') || src.slice(src.indexOf('  async function commitCustomDropdown('), src.indexOf('  const DISABLED_ONLY_RE = '));
eq('demographic lists use it', /hispanic\|latino[^\n]*\n[^\n]*\n\s*pick = real\.find\(o => isDeclineOption/.test(cc), true);
eq('a shut list is pressed again', /getAttribute\('aria-expanded'\) === 'false'\) \{ triggerMouse\(combo\)/.test(cc), true);

// The page: form > [CV part (file, "Enter manually")] + [letter part (file)].
const el = (text, files, parent) => ({ innerText: text, parentElement: parent || null, querySelectorAll: () => ({ length: files }) });
const find = (hosts) => new Function('deepAll', lines.find((l) => l.startsWith('  const COVER_UPLOAD_RE = ')) + '\n' + body('coverLetterBlock') + '\nreturn coverLetterBlock();')(() => hosts);
const form = el('Resume/CV Attach Enter manually Cover Letter Attach Enter manually', 2);
const cv = el('Resume/CV Attach Enter manually', 1, form), letter = el('Cover Letter Attach Enter manually', 1, form);
eq('the letter\'s own part is found, not the form around the CV', find([cv, letter]), letter);
eq('no letter part of its own: none', find([cv]), null);
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
