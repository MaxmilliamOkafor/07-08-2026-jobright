/* v18.08 — "I am a protected veteran, but I choose not to self-identify the classifications" says you
   ARE one: it is never taken as the way of not answering. Usage: node tests/v18008.test.js "<extension dir>" */
const fs = require('fs'), path = require('path');
const EXT = process.argv[2] || path.resolve(__dirname, '../AAAA - Jobright Autofill');
let pass = 0, fail = 0;
const eq = (n, a, b) => { if (a === b) { pass++; console.log('  ok   ' + n); } else { fail++; console.log(`  FAIL ${n}: ${JSON.stringify(a)}`); } };
const CLAIM = 'I Am A Protected Veteran, But I Choose Not To Self-Identify The Classifications To Which I Belong';
const NOT = ['I choose not to identify', "I don't wish to answer", 'I do not wish to answer', 'Prefer not to say', 'Decline to self-identify', 'I am not disclosing, prefer not to say'];
const read = (f) => fs.readFileSync(path.join(EXT, f), 'utf8').replace(/\r\n/g, '\n');
const between = (s, a, b) => s.slice(s.indexOf(a), s.indexOf(b, s.indexOf(a)) + b.length);
const e = read('ua-enhancement.js'), w = read('ua-wd-engine.js');
const wd = new Function(between(e, '  const wdRx = ', ';\n') + between(e, '  const saysNothing = ', ';\n') + between(e, '  const WD_DECLINE_RX = ', ']));') + 'return WD_DECLINE_RX')();
const en = new Function(between(w, '  var rx = ', ';\n') + between(w, '  var saysNothing = ', ';\n') + between(w, '  var DECLINE_RX = ', ']));') + 'return DECLINE_RX')();
const form = new Function(between(e, '  function isDeclineOption(', '\n  }') + 'return isDeclineOption')();
for (const [n, f] of [['Workday lists', (x) => wd.test(x)], ['the Workday engine', (x) => en.test(x)], ['every other form', form]]) {
  eq(n + ': a claim is not a way of not answering', f(CLAIM), false);
  eq(n + ': "Yes, I am one, but prefer not to say more" is a claim', f('Yes, but I prefer not to say more'), false);
  for (const x of NOT) eq(n + ': "' + x + '" is', f(x), true);
}
eq('no list is read the old way', /find\(\(?o\)? => \/prefer not\|/.test(e), false);
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
