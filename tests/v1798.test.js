/* v17.98 — optimhire.com is not the "Hire" application system. Editing your own
   profile there was read as answering an employer, so "Company name" became
   Citigroup, "Date from" 2019 and "Authorization type" U.S. Citizen on later forms.
   v17.99 — the same on Jobright's own profile page ("Company" became Citigroup Inc).
   Usage: node tests/v1798.test.js "<extension dir>" */
const fs = require('fs'), path = require('path');
const src = fs.readFileSync(path.join(process.argv[2], 'ua-enhancement.js'), 'utf8').replace(/\r\n/g, '\n');
let pass = 0, fail = 0;
const eq = (n, g, w) => { if (g === w) { pass++; console.log('  ok   ' + n); } else { fail++; console.log(`  FAIL ${n}: got ${g}, want ${w}`); } };
const re = eval(/\{ n: 'Hire', p: (\/.*?\/i) \}/.exec(src)[1]);
eq('optimhire.com is not the Hire system', re.test('https://optimhire.com/d/profile'), false);
eq('hire.com still is', re.test('https://acme.hire.com/jobs/1'), true);
eq('and so is the bare domain', re.test('https://hire.com/x'), true);
const a = src.indexOf('  function learningAllowed() {'), fn = src.slice(a, src.indexOf('\n  }\n', a) + 4);
const on = (hostname, pathname = '/', jr = false) => new Function('location', 'window', 'document', 'isJobright', fn + '; return learningAllowed();')({ hostname, pathname }, { __uaIsEligiblePage: () => true }, { documentElement: { getAttribute: () => '1' } }, () => jr);
eq('nothing is learned on OptimHire', on('optimhire.com'), false);
eq('nor on LazyApply', on('app.lazyapply.com'), false);
eq('nor on your Jobright profile page', on('jobright.ai', '/jobs/profile', true), false);
eq('Jobright elsewhere still learns', on('jobright.ai', '/jobs/info/1', true), true);
eq('a real application still teaches it', on('boards.greenhouse.io'), true);
console.log(`\n  v17.99: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
