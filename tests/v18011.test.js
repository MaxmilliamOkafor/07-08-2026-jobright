/* v18.11 — you are bound by no confidentiality, patent, non-compete or similar agreement (29 Dec 2026).
   Usage: node tests/v18011.test.js "<extension dir>" */
const fs = require('fs'), path = require('path');
const src = fs.readFileSync(path.join(process.argv[2] || 'AAAA - Jobright Autofill', 'ua-enhancement.js'), 'utf8');
let pass = 0, fail = 0;
const eq = (n, a, b) => { a === b ? pass++ : fail++; console.log(`  ${a === b ? 'ok  ' : 'FAIL'} ${n}${a === b ? '' : ' — got ' + JSON.stringify(a)}`); };
const lines = src.replace(/\r\n/g, '\n').split('\n');
const fn = (n) => { const i = lines.findIndex((l) => l.startsWith('  function ' + n + '(')); return i < 0 ? '' : lines.slice(i, lines.findIndex((l, k) => k > i && l === '  }') + 1).join('\n'); };
if (!fn('agreementAsks')) { console.log('  FAIL no agreement rule in this version'); process.exit(1); }
const ans = new Function(fn('agreementAsks') + '\n' + fn('agreementAnswer') + '\nreturn agreementAnswer;')();
const HELD = [
 "Are you bound by a continuing confidentiality or patent agreement or any agreements that contain a restrictive covenant including a non-compete, non-solicitation or non-disclosure?",
 "Are you subject to a non-compete agreement?",
 "Are you restricted by a non-competition clause?",
 "Are you bound by any confidentiality agreement?",
 "Are you currently bound by a confidentiality, non-disclosure or invention assignment agreement with a current or former employer?",
 "Are you party to any non-disclosure agreement (NDA) with a previous employer?",
 "Do you have any patent or invention assignment agreements with a former employer?",
 "Do you have any agreements with current or former employers that would restrict your ability to work for us?",
 "Have you signed a non-compete, non-solicit or confidentiality agreement with your current employer?",
 "Are you under any contractual obligation or restrictive covenant that could limit your ability to perform this job?",
 "Are you bound by any agreements, such as non-solicitation or trade secret agreements, that may affect your employment with us?",
 "Are you subject to any post-employment restrictions?",
 "Do you have a non-compete?"
];
const FREE = [
 "Are you free from any non-compete or restrictive covenant?",
 "Can you confirm that you are not bound by any non-compete agreement?"
];
const OTHER = [
 "Are you willing to sign a confidentiality agreement?",
 "Would you be willing to sign a non-disclosure agreement?",
 "Are you willing to sign a non-compete agreement?",
 "Do you agree to keep the interview process confidential?",
 "Do you have experience drafting non-disclosure agreements?",
 "Do you have experience with patent law?",
 "If you are bound by a non-compete agreement, please describe it.",
 "Do you have any prior inventions to exclude from the invention assignment agreement?"
];
for (const q of HELD) eq('No: ' + q.slice(0, 80), ans(q, {}), 'no');
for (const q of FREE) eq('Yes: ' + q.slice(0, 80), ans(q, {}), 'yes');
for (const q of OTHER) eq('another question: ' + q.slice(0, 70), ans(q, {}), '');
eq('your own setting wins', ans(HELD[1], { non_compete: 'Yes' }), 'yes');
for (const f of ['guessValue', 'determineYesNo']) eq(f + ' asks it first', /agreementAnswer\(/.test(fn(f).split('\n').slice(0, 5).join('\n')), true);
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
