/* v17.87 — Okta (Greenhouse), live run with the real profile, 9 Dec 2026.
   After Submit, Greenhouse asked for an 8-character security code. The notice
   sat under the form, below a long job description, past the first 4,000
   characters of page text, so the wall was never seen, the code box counted
   as an empty required field and the job failed. Greenhouse also mails the
   code from no-reply@us.greenhouse-mail.io, a host the mailbox search did not
   accept.

   Usage: node tests/v1787.test.js "<ext dir>" */
'use strict';
const fs = require('fs'), path = require('path');
const EXT = process.argv[2] || path.resolve(__dirname, '../AAAA - Jobright Autofill');
const src = fs.readFileSync(path.join(EXT, 'ua-enhancement.js'), 'utf8');

let pass = 0, fail = 0;
const ok = (c, n) => { if (c) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n); } };
function body(name) {
  const lines = src.split('\n');
  const start = lines.findIndex((l) => new RegExp('^  (async )?function ' + name + '[(]').test(l));
  if (start < 0) throw new Error('missing ' + name);
  const end = lines.findIndex((l, i) => i > start && l === '  }');
  return lines.slice(start, end + 1).join('\n');
}
const wallRe = src.match(/^  const VERIFY_WALL_RE = .*;$/m)[0];
const numWords = src.match(/^  const NUM_WORDS = .*;$/m)[0];
const helper = src.includes('function pageHeadAndTail(') ? body('pageHeadAndTail') : '';

function page(text, { form = true, codeBox = true } = {}) {
  const x = {};
  new Function('exports', 'document', 'hasApplicationForm', 'verificationCodeField', `${wallRe}\n${numWords}\n${helper}
    ${body('detectEmailVerificationWall')}${body('verificationCodeLength')}
    exports.wall = detectEmailVerificationWall; exports.len = verificationCodeLength;`)(
    x, { body: { innerText: text } }, () => form, () => (codeBox ? {} : null));
  return x;
}

const jd = ('Okta secures AI by building the trusted, neutral infrastructure for identity. ' +
  'You will design, build and run services used by millions of people every day. ').repeat(80);
const notice = '\nSubmit application\nA verification code was sent to maxokafordev@gmail.com. ' +
  'To submit your application, enter the 8-character code\nSecurity code\n';

const okta = page(jd + notice + 'Powered by Greenhouse\nPrivacy Policy\n');
ok(jd.length > 8000, 'the job description is longer than the old 4,000-character window');
ok(okta.wall() === true, 'Okta: code notice under a long job description is seen as a verification wall');
ok(okta.len() === 8, 'Okta: the 8-character code length is read from the end of the page');

const short = page('Check your email\nWe have sent you a code. Enter the 6-digit code below.');
ok(short.wall() === true && short.len() === 6, 'short page: still seen, 6-digit code');

const plain = page(jd + '\nSubmit application\nPowered by Greenhouse\n');
ok(plain.wall() === false, 'a long application page with no code notice is not a wall');

const formNoBox = page(jd + notice, { form: true, codeBox: false });
ok(formNoBox.wall() === false, 'a page that still holds the form and no code box is not a wall');

const mid = page('x'.repeat(5000) + notice + 'y'.repeat(5000));
ok(typeof mid.wall() === 'boolean', 'a notice in the middle of a very long page does not throw');

const hostLine = /hosts\.push\('greenhouse-mail\.io'\)/.test(body('resolveEmailVerification__impl'));
ok(hostLine, 'Greenhouse pages accept mail from greenhouse-mail.io when looking for the code');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
