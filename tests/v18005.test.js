/* v18.05 — "Lucan, Ireland" in location boxes (28 Dec 2026): the city is Dublin. The postal
   town stays in a postal address. Usage: node tests/v18005.test.js "<extension dir>" */
const fs = require('fs'), path = require('path');
const EXT = process.argv[2] || path.resolve(__dirname, '../AAAA - Jobright Autofill');
const src = fs.readFileSync(path.join(EXT, 'ua-enhancement.js'), 'utf8').replace(/\r\n/g, '\n');
let pass = 0, fail = 0;
const eq = (n, a, b) => { if (a === b) { pass++; console.log('  ok   ' + n); } else { fail++; console.log(`  FAIL ${n}: ${JSON.stringify(a)}`); } };
const lines = src.split('\n');
const body = (n) => { const a = lines.findIndex((l) => l.startsWith('  function ' + n + '(')); return a < 0 ? '' : lines.slice(a, lines.findIndex((l, i) => i > a && l === '  }') + 1).join('\n'); };
const one = (n) => lines.find((l) => l.startsWith('  const ' + n + ' = ')) || '';
let F = {};
try { F = new Function(`const DEFAULTS = { country: 'Ireland' };\n${['IE_SAME_NAME_COUNTIES', 'IE_DUBLIN_TOWNS', 'IE_CITIES'].map(one).join('\n')}\n${['irishCountyFor', 'homeCity', 'isPostalTown', 'placeAnswer', 'locationQuery', 'srLocationQueries'].map(body).join('\n')}\nreturn { homeCity, isPostalTown, placeAnswer, locationQuery, srLocationQueries };`)(); } catch (e) { console.log(e.message); }
const run = (f, ...a) => { try { return F[f](...a); } catch (e) { return 'ERR ' + e.message; } };
const me = { city: 'Lucan', state: 'Dublin', county: 'Dublin', country: 'Ireland' };
eq('where you are based', run('placeAnswer', me), 'Dublin, Ireland');
eq('a location list is searched for', run('locationQuery', me), 'Dublin, Ireland');
eq('a city list is searched for', run('locationQuery', me, true), 'Dublin');
eq('SmartRecruiters is searched for', run('srLocationQueries', me).join(' | '), 'Dublin | Dublin, Ireland');
eq('no county saved: the town is known', run('homeCity', { city: 'Lucan', country: 'IE' }), 'Dublin');
eq('a county without a city of that name keeps the town', run('homeCity', { city: 'Athlone', county: 'Westmeath', country: 'Ireland' }), 'Athlone');
eq('elsewhere nothing changes', run('homeCity', { city: 'Croydon', county: 'London', country: 'United Kingdom' }) + '|' + run('locationQuery', { city: 'Austin', state: 'Texas', country: 'United States' }), 'Croydon|Austin, Texas, United States');
for (const t of ['Lucan', 'Lucan, Ireland', 'Lucan, Leinster, Ireland', 'Lucan, County Dublin, Ireland']) eq('"' + t + '" is your postal town', run('isPostalTown', t, me), true);
for (const t of ['Lucan, Ontario, Canada', 'Dublin, Ireland', 'Lucan Demesne is a park', '21 Test Road, Lucan']) eq('"' + t + '" is not', run('isPostalTown', t, me), false);
{ // "why us?" in other words
  const m = src.match(/if \((\/\^what\\b\.\{0,80\}.*?)\) return whyAnswer\(\);/), t = m ? new Function('l', 'return ' + m[1] + ';') : () => 'missing';
  for (const q of ['what about motive makes it an appealing place to work', 'what attracted you to this role', 'what excites you about stripe']) eq('"' + q + '" is answered as why us', t(q), true);
  for (const q of ['what is your notice period', 'what are your hobbies and interests outside work', 'what was your most complex project']) eq('"' + q + '" is not', t(q), false);
}
{ // Lever empties its location box on blur and searches half a second after a keydown
  const a = lines.findIndex((l) => l.startsWith('  async function leverLocation(')), f = lines.slice(a, lines.findIndex((l, i) => i > a && l === '  }')).join('\n');
  eq('Lever: the city is typed without leaving the box', a > 0 && !/nativeSet\(el/.test(f) && /'keydown'/.test(f), true);
  eq('"please specify" never gets your town', /please\.\?specify\|other\.\?please\/\.test\(l\)\) return '';/.test(src), true);
}
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
