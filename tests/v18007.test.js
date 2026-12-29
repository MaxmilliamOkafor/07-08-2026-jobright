/* v18.07 — Isar Aerospace's Greenhouse form (29 Dec 2026): every citizenship on a list that takes
   several, never a birth country taken from the address, never "Disabled" because it was the only
   choice, and no "A job needs you" pop-up. Usage: node tests/v18007.test.js "<extension dir>" */
const fs = require('fs'), path = require('path');
const EXT = process.argv[2] || path.resolve(__dirname, '../AAAA - Jobright Autofill');
const src = fs.readFileSync(path.join(EXT, 'ua-enhancement.js'), 'utf8').replace(/\r\n/g, '\n');
let pass = 0, fail = 0;
const eq = (n, a, b) => { if (a === b) { pass++; console.log('  ok   ' + n); } else { fail++; console.log(`  FAIL ${n}: ${JSON.stringify(a)}`); } };
const lines = src.split('\n');
const body = (n) => { const a = lines.findIndex((l) => l.startsWith('  function ' + n + '(')); return a < 0 ? '' : lines.slice(a, lines.findIndex((l, i) => i > a && l === '  }') + 1).join('\n'); };
const one = (n) => lines.find((l) => l.startsWith('  const ' + n + ' = ')) || '';
const F = new Function(`let _policyProfile = {};\n${['BIRTH_PLACE_RE', 'DISABLED_ONLY_RE', 'CITIZEN_LIST_RE', 'CITIZEN_OTHER_RE'].map(one).join('\n')}\n${body('unsaidOption')}\nreturn { BIRTH_PLACE_RE, CITIZEN_LIST_RE, CITIZEN_OTHER_RE, unsaidOption };`)();
const cz = (q) => F.CITIZEN_LIST_RE.test(q) && !F.CITIZEN_OTHER_RE.test(q);
eq('"Select your citizenship(s) (both present and past)" is a list of yours', cz('Select your citizenship(s) (both present and past)'), true);
eq('"Nationality" is', cz('Nationality*'), true);
eq('"Second citizenship" is not', cz('Second citizenship'), false);
eq('"Citizenship at birth" is not', cz('Citizenship at birth'), false);
for (const q of ['Country of birth', 'Place of birth', 'In which country were you born?']) eq(`"${q}" asks where you were born`, F.BIRTH_PLACE_RE.test(q), true);
for (const q of ['Date of birth', 'Country of residence', 'Country']) eq(`"${q}" does not`, F.BIRTH_PLACE_RE.test(q), false);
const Q = 'Are you severely disabled or equivalent to a severely disabled person?', id = (x) => x;
eq('"Disabled" / "No selection": nothing is claimed', F.unsaidOption(['No selection', 'Disabled'], id, Q), 'No selection');
eq('a Yes / No list is not touched', F.unsaidOption(['Yes', 'No'], id, Q), null);
eq('another question is not touched', F.unsaidOption(['No selection', 'Dublin'], id, 'Office'), null);
eq('the board\'s region is not the employer', /\(eu\|us\|uk\|ca\|au\)/.test(src), true);
eq('no "needs you" pop-up from the queue', /notify\('A job needs you'/.test(fs.readFileSync(path.join(EXT, 'ua-orchestrator.js'), 'utf8')), false);
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
