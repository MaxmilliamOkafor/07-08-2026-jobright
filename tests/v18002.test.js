/* v18.02 — two citizenships (28 Dec 2026): "Are you a US citizen?" and "Do you hold an
   additional citizenship?" were answered as if you held one. Which countries comes from your
   Jobright account; the export-control follow-up takes N/A, as that form's own note asks.
   Usage: node tests/v18002.test.js "<extension dir>" */
const fs = require('fs'), path = require('path');
const EXT = process.argv[2] || path.resolve(__dirname, '../AAAA - Jobright Autofill');
const src = fs.readFileSync(path.join(EXT, 'ua-enhancement.js'), 'utf8').replace(/\r\n/g, '\n');
let pass = 0, fail = 0;
const ok = (n, v) => { if (v) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n); } };
const safe = (f) => { try { return f(); } catch (e) { return 'ERR ' + e.message; } };
const lines = src.split('\n');
const body = (n) => { const a = lines.findIndex((l) => l.startsWith('  function ' + n + '(')); return a < 0 ? '' : lines.slice(a, lines.findIndex((l, i) => i > a && l === '  }') + 1).join('\n'); };
const prof = safe(() => new Function(body('countryName') + '\n' + body('profileFromJobright') + '\nreturn profileFromJobright;')());
const auth = (list) => ({ personalInfo: {}, location: { country: 'IE' }, employmentInfo: { workAuthorizations: list.map(([country, citizenship]) => ({ country, citizenship })) } });
// v18.04: British too, confirmed the same day.
const two = prof(auth([['US', 'Yes'], ['GB', 'Yes'], ['IE', 'Yes']]));
ok('your Jobright account: Ireland, the United States and the United Kingdom', two.nationality === 'Ireland' && two.second_nationality === 'United States' && two.third_nationality === 'United Kingdom');
ok('one country ticked: one citizenship', prof(auth([['IE', 'Yes'], ['US', 'No']])).second_nationality === undefined);
ok('nothing ticked: nothing said', prof(auth([])).nationality === undefined);

const reLines = (src.match(/^  const [A-Z][A-Z0-9_]*_RE = \/.*\/[a-z]*;$/gm) || []).join('\n');
const at = lines.findIndex((l) => l.startsWith('  const LOC_COUNTRY_ALIASES = {'));
const loc = lines.slice(at, lines.findIndex((l, i) => i > at && l === '  };') + 1).join('\n') + '\n' + lines.find((l) => l.startsWith('  const LOC_EU = '));
const d = (q, p) => safe(() => new Function('_policyProfile', 'q', `${reLines}\nconst DEFAULTS = { years: '7', country: 'Ireland' };\n${loc}\n${require('./claims-lib.js')(src)}
  ${['yearsAnswer', 'knockoutPolicy', 'workAuthorisationAnswer', 'workAuthOptionIndex', 'locatedInAnswer', 'additionalCitizenshipAnswer', 'packKnockoutNo', 'determineYesNo'].map(body).join('\n')}
  return determineYesNo(q);`)(p, q.toLowerCase()));
for (const q of ['Are you a British citizen?', 'Are you a UK citizen?', 'Are you a UK national?', 'Do you hold British citizenship?', 'Do you hold more than one citizenship?', 'Are you a US citizen?', 'Are you a U.S. citizen?', 'Are you an Irish citizen?', 'Are you an EU citizen?', 'Do you hold dual citizenship?', 'Are you a U.S. person?',
  'Do you hold an ADDITIONAL citizenship, nationality, or permanent residency of any other country that is NOT Iran, Cuba, Syria, or North Korea?']) ok(q.slice(0, 60) + ' Yes', d(q, two) === 'yes');
for (const q of ['Are you a German citizen?', 'Are you a citizen, national or permanent resident of Iran, Cuba, North Korea or Syria?']) ok(q.slice(0, 60) + ' No', d(q, two) === 'no');

const hist = ['Meta Platforms Inc', 'Accenture plc', 'Citigroup Inc'].map((company) => ({ company, title: 'Engineer' }));
for (const q of ['Have you ever worked for Citi?', 'Have you previously been employed by Citigroup?', 'Have you ever worked for Citibank?', 'Have you ever worked for Meta?', 'Have you ever worked for Accenture Ltd or any of its affiliates?']) ok('CV names in full: ' + q + ' Yes', d(q, { work_experience: hist, current_company: hist[0].company }) === 'yes');
for (const q of ['Have you ever worked for Citizens Bank?', 'Have you ever worked for Stripe?']) ok('CV names in full: ' + q + ' No', d(q, { work_experience: hist, current_company: hist[0].company }) === 'no');
const named = prof({ personalInfo: {}, workExperience: [{ job_title: 'Engineer', organization: 'Meta', dates: { is_current: true } }] });
ok('an old copy of the account that says "Meta": the full name goes in', named.current_company === 'Meta Platforms Inc');

const status = (place, more = []) => safe(() => new Function('_policyProfile', 'location', 'document', `${reLines}\n${loc}\n${require('./claims-lib.js')(src)}\nreturn liveChoice;`)(two, { pathname: '/', hostname: 'x' },
  { title: '', querySelectorAll: () => [{ textContent: place }] })('What is your work authorization status?', ['No answer', 'U.S. Citizen/Permanent Resident', 'I have an ongoing application for a permit', ...more, 'Irish citizen']));
ok('three on one list, a London job: British citizen (v18.04)', status('London, United Kingdom', ['British citizen']) === 'British citizen' && status('Dublin, Ireland', ['British citizen']) === 'Irish citizen');
ok('both on one list, a Dublin job: Irish citizen (v18.03)', status('Dublin, Ireland') === 'Irish citizen');
ok('both on one list, no place known: Irish citizen', status('') === 'Irish citizen');
ok('both on one list, a US job: US citizen', status('New York, United States') === 'U.S. Citizen/Permanent Resident');

const pick = (texts, dec, q) => safe(() => new Function('texts', 'dec', 'q', `${reLines}\nconst workAuthorisationAnswer = () => null, isDeclineOption = () => false;\n${body('optionPolarity')}\n${body('exportFollowUpNA')}\n${body('optionIndexForDecision')}\nreturn texts[optionIndexForDecision(texts, dec, q)];`)(texts, dec, q));
const FIN = 'US Export Control laws 2026: Do you hold an ADDITIONAL citizenship, nationality, or permanent residency of any other country that is NOT Iran, Cuba, Syria or North Korea?';
ok('Fin: N/A', pick(['N/A', 'Yes', 'No'], 'yes', FIN) === 'N/A');
ok('the same question with only Yes and No: Yes', pick(['Yes', 'No'], 'yes', FIN) === 'Yes');
ok('a plain "dual citizenship?" with N/A on offer: Yes', pick(['N/A', 'Yes', 'No'], 'yes', 'Do you hold dual citizenship?') === 'Yes');
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
