/* v18.10 — a school list that opens on its first hundred names (Greenhouse, 29 Dec 2026): your own school by
   name, else the list's "Other", else blank; never another school that shares a word with yours.
   Usage: node tests/v18010.test.js "<extension dir>" */
const fs = require('fs'), path = require('path');
const src = fs.readFileSync(path.join(process.argv[2] || 'AAAA - Jobright Autofill', 'ua-enhancement.js'), 'utf8');
let pass = 0, fail = 0;
const eq = (n, a, b) => { const ok = JSON.stringify(a) === JSON.stringify(b); ok ? pass++ : fail++; console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${n}${ok ? '' : ' — got ' + JSON.stringify(a)}`); };
const a = src.indexOf('  const SCHOOL_LIST_RE = '), b = src.indexOf('  async function commitCustomDropdown(');
const other = src.split('\n').find((l) => l.startsWith('  const PICK_OTHER_RE = ')) || '';
if (a < 0) { console.log('  FAIL no school rule in this version'); process.exit(1); }
const ALL = ['Abilene Christian University', 'Imperial Valley College', 'London Business School', 'Imperial College London', 'University of Derby', 'Other'];
const run = async (education, id, all) => {
  let picked = null; const box = { id, value: '', getAttribute: () => 'true', focus() {} }, combo = { id: '' };
  const f = new Function('getProfile', 'comboText', 'nativeSet', 'waitUntil', 'triggerMouse', 'comboHasValue', 'commitByKeyboard', 'escapeList', 'LOG', 'sleep', other + '\n' + src.slice(a, b) + '\nreturn { pickSchoolOption, SCHOOL_LIST_RE };')(
    async () => ({ education }), (o) => o, (el, v) => { el.value = v; }, async (c) => c(), (o) => { if (typeof o === 'string') picked = o; }, () => !!picked, async () => {}, () => {}, () => {}, async () => {});
  const shown = () => all.filter((o) => o.toLowerCase().includes(box.value.toLowerCase()));
  await f.pickSchoolOption(combo, box, (education[0] || {}).school, shown, all.slice(0, 3));
  return [picked, box.value, f.SCHOOL_LIST_RE];
};
(async () => {
  const E = [{ school: 'Imperial College London' }, { school: 'University of Derby' }];
  eq('your school, not one sharing a word', (await run(E, 'school--0', ALL))[0], 'Imperial College London');
  eq('the second box gets the second school', (await run(E, 'school--1', ALL))[0], 'University of Derby');
  eq('a school the list does not hold: "Other"', (await run([{ school: 'Sample College' }], 'school--0', ALL))[0], 'Other');
  const none = await run([{ school: 'Sample College' }], 'school--0', ALL.slice(0, 5));
  eq('no "Other" either: blank, nothing left typed', none.slice(0, 2), [null, '']);
  eq('a box for a school you do not have stays blank', (await run(E, 'school--2', ALL))[0], null);
  const re = none[2];
  for (const q of ['School*', 'School', 'University', 'School or University*', 'Name of your university']) eq('"' + q + '" is a school list', re.test(q), true);
  for (const q of ['Have you attended our school?', 'School district you live in', 'Degree', 'College of preference']) eq('"' + q + '" is not', re.test(q), false);
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})();
