/* v17.93 — three faults found by the 22 Dec 2026 audit, and what replaced them:
     1. autofill-coordinator.js kept every short answer typed on any website
        (card numbers too), took values from web pages, and typed them into forms;
     2. a Yes/No question nothing recognised was answered Yes: PhD, registered
        nurse, CISSP, "U.S. person";
     3. a passcode from any sender in the signed-in Gmail could go into a form.
   Usage: node tests/v1793.test.js "<ext dir>" */
const fs = require('fs'), path = require('path');
const EXT = process.argv[2];
const rd = (f) => fs.readFileSync(path.join(EXT, f), 'utf8').replace(/\r\n/g, '\n');
const src = rd('ua-enhancement.js');
require('./home-lib.js')(src);
let pass = 0, fail = 0;
const eq = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) pass++; else { fail++; console.log(`  FAIL ${n}\n       got  ${JSON.stringify(g)}\n       want ${JSON.stringify(w)}`); } };
const lines = src.split('\n');
const body = (name) => { const i = lines.findIndex((l) => new RegExp('^  (async )?function ' + name + '\\(').test(l)); if (i < 0) throw new Error(name); return lines.slice(i, lines.findIndex((l, k) => k > i && l === '  }') + 1).join('\n'); };
const reLines = (src.match(/^  const [A-Z][A-Z0-9_]*_RE = \/.*\/[a-z]*;$/gm) || []).join('\n');
const a = lines.findIndex((l) => l.startsWith('  const LOC_COUNTRY_ALIASES = {'));
const loc = lines.slice(a, lines.findIndex((l, i) => i > a && l === '  };') + 1).join('\n') + '\n' + lines.find((l) => l.startsWith('  const LOC_EU = '));
const make = (profile, manual) => {
  const x = {};
  new Function('x', 'profile', `${reLines}\n${loc}\nconst LOG = () => {}; const DEFAULTS = { years: '9', country: 'Ireland', notice: '1 month' }; let _policyProfile = profile;
    ${require('./claims-lib.js')(src, manual)}
    ${['locatedInAnswer', 'yearsAnswer', 'knockoutPolicy', 'workAuthorisationAnswer', 'additionalCitizenshipAnswer', 'packKnockoutNo', 'determineYesNo', 'safeKnockoutAnswer', 'isSecretAnswer'].map(body).join('\n')}
    x.d = (q) => determineYesNo(q.toLowerCase()); x.safe = safeKnockoutAnswer; x.secret = isSecretAnswer;`)(x, profile);
  return x;
};

const ENG = { nationality: 'Irish', skills: 'Python, SQL, Airflow, AWS', certifications: 'AWS Certified Data Engineer, PMP', languages: 'English (native), German (basic), French fluent',
  education: [{ school: 'TU Dublin', degree: 'Masters in Data Science' }, { school: 'TU Dublin', degree: 'BSc Computer Science' }], drivers_license: 'Yes',
  work_experience: [{ title: 'Data Engineer', company: 'Initech', start_date: '2020-01', is_current: true, description: 'Built Kafka pipelines and mentored junior engineers. Stakeholder management across teams.' }] };
const table = (name, p, rows, manual) => { const m = make(p, manual); for (const [q, w] of rows) eq(`${name}: ${q}`, m.d(q), w); };

table('empty profile', {}, [
  ['Do you have a PhD in Computer Science?', ''], ['Are you a registered nurse?', ''], ['Are you CISSP certified?', ''], ['Are you a licensed attorney?', ''],
  ['Are you a U.S. person as defined by ITAR?', ''], ['Are you a U.S. citizen?', ''], ['Do you speak Japanese at a professional level?', ''],
  ['Do you have experience with COBOL?', ''], ['Do you have a valid driver\'s license?', ''], ['Do you have a bachelor\'s degree?', ''], ['Do you own a horse?', ''], ['Do you have strong communication skills?', 'yes'], ['Are you proficient in Microsoft Office?', 'yes'], ['Do you have experience working in a fast-paced environment?', 'yes'],
  ['Do you have strong communication skills and Java experience?', ''],
  ['Do you hold an active TS/SCI security clearance?', 'no'],
]);
table('data engineer', { ...ENG, city: 'Dublin', linkedin: 'linkedin.com/in/x' }, [
  ['Are you currently employed?', 'yes'], ['Do you have a LinkedIn profile?', 'yes'], ['Are you based in Dublin?', 'yes'], ['Are you based in Austin?', ''],
  ['Do you have a PhD in Computer Science?', 'no'], ['Do you have a Master\'s degree?', 'yes'], ['Do you have a bachelor\'s degree in Computer Science or a related field?', 'yes'],
  ['Do you have a bachelor\'s degree in Nursing?', ''], ['Do you have an MBA?', 'no'], ['Do you have a university degree?', 'yes'],
  ['Are you PMP certified?', 'yes'], ['Are you CISSP certified?', ''], ['Are you a registered nurse?', ''],
  ['Are you a U.S. citizen?', 'no'], ['Are you an Irish citizen?', 'yes'], ['Are you a citizen of the European Union?', 'yes'], ['Are you a citizen or permanent resident of Canada?', ''], ['Are you a U.S. person as defined by ITAR?', ''],
  ['Do you speak French fluently?', 'yes'], ['Do you speak fluent German?', 'no'], ['Do you speak Japanese at a professional level?', 'no'], ['Are you fluent in English?', 'yes'],
  ['Do you have experience with Python and SQL?', 'yes'], ['Do you have experience with Kafka?', 'yes'], ['Do you have experience with Java?', ''], ['Do you have experience with Python and COBOL?', ''], ['Do you have experience with Python or Java?', 'yes'],
  ['Do you have experience mentoring junior engineers?', 'yes'], ['Have you managed 50+ people?', ''], ['Do you have a valid driving licence?', 'yes'],
]);
// What you are willing and allowed to do is still answered.
for (const p of [{}, ENG]) table('unchanged', p, [
  ['Are you legally authorized to work in the United States?', 'yes'], ['Will you now or in the future require visa sponsorship?', 'no'], ['Do you have the right to work in Ireland?', 'yes'],
  ['Are you a US citizen or otherwise legally authorized to work in the US?', 'yes'], ['Are you willing to relocate?', 'yes'], ['Are you at least 18 years of age?', 'yes'], ['Do you agree to a background check?', 'yes'],
  ['Are you comfortable working weekends?', 'yes'], ['I declare the information given is true and complete', 'yes'], ['Do you accept the terms and conditions?', 'yes'], ['Do you have a reliable internet connection?', 'yes'], ['Can you commute to our Dublin office?', 'yes'], ['Have you been convicted of a felony?', 'no'], ['May we text you?', 'no'], ['Have you worked with us before?', 'no'],
  ['Are you AWS certified?', 'yes'], ['Do you hold an additional citizenship?', p.nationality ? 'no' : 'yes'], ['I certify that the information provided is true', 'yes'], ['Is your notice period less than 3 months?', 'yes'], ['Is your notice period under 2 weeks?', 'no'],
]);
// Answered once, used for every wording of the same claim, and only that claim.
table('your answer', {}, [
  ['Are you proficient in Kubernetes?', 'yes'], ['Do you have hands-on Kubernetes experience?', 'yes'], ['Do you have experience with Kubernetes and Java?', ''],
  ['Do you hold a CISSP certification?', 'no'], ['Do you possess a driver\'s licence?', 'yes'], ['Do you speak fluent German?', ''],
], { 'Do you have experience with Kubernetes?': 'Yes', 'Are you CISSP certified?': 'No', 'Do you have a valid driving licence?': 'Yes', 'Do you speak basic German?': 'Yes' });
{
  const m = make({});
  eq('a loosely matched saved Yes does not settle a claim', m.safe('Yes', 'Are you CISSP certified?'), '');
  eq('a saved salary is not touched', m.safe('85000', 'Desired salary'), '85000');
  for (const [q, v] of [['Card number', '4242 4242 4242 4242'], ['Number', '4242424242424242'], ['CVV', '123'], ['Expiry (MM/YY)', '01/30'], ['IBAN', 'IE12BOFI90000112345678'], ['Social Security Number', '123-45-6789'], ['Verification code', '739204'], ['Your number', '123-45-6789']]) eq('never learned: ' + q, m.secret(q, v), true);
  for (const [q, v] of [['Phone', '+353 87 123 4567'], ['Do you have experience with Swift?', 'Yes'], ['Notice period', '1 month'], ['Start date (MM/YYYY)', '01/2027'], ['Desired salary', '60000'], ['Postal code', 'D02 X285']]) eq('still learned: ' + q, m.secret(q, v), false);
}
eq('the decider no longer ends in Yes', /return 'yes'; \/\/ Default/.test(src), false);
eq('answers are learned on job applications only', /if \(isSecretAnswer\(question, answer\) \|\| !learningAllowed\(\)\) return;/.test(body('learnManualAnswer')), true);
eq('the chat handler has no answers of its own', /'60000'\s*:|\? '9'/.test(src.slice(src.indexOf('NEW ATS CHATBOT HANDLERS'), src.indexOf('RESUME KEYWORD OPTIMIZER'))), false);

// The coordinator keeps no values and takes none from the page.
const co = rd('autofill-coordinator.js');
eq('no answer bank', /data-afc-msg|afc:answer|storage\.local\.(set|get)/.test(co), false);
eq('the old bank is deleted', /storage\.local\.remove\('afc_bank'/.test(co), true);

// Written answers: nothing invented.
{
  const star = src.slice(src.indexOf('STAR-FORMAT BEHAVIORAL ANSWER ENGINE'), src.indexOf('SHADOW DOM + IFRAME DEEP SCANNER'));
  const said = star.match(/answer: `[^`]*`/g) || [];
  eq('the behavioural answers are still there', said.length, 15);
  eq('…with no invented figure or event', said.filter((a) => /\d+%|\b\d+x\b|Situation:|Result:|\bI (led|shipped|reduced|introduced|migrated)\b/.test(a)), []);
  eq('no certificate is claimed for you', /AWS Certified Solutions Architect – Professional/.test(src), false);
  eq('no resume result is made up', /velocity by 30%|impacting thousands of users/.test(src), false);
  const pick = (name) => { const i = lines.findIndex((l) => l.startsWith('  function ' + name + '(')); return lines.slice(i, lines.findIndex((l, k) => k > i && l === '  }') + 1).join('\n'); };
  const r = {};
  new Function('r', pick('buildResumeFromProfile') + '\n' + pick('tailorResumeText') + '\nr.b = buildResumeFromProfile; r.t = tailorResumeText;')(r);
  const cv = r.b({ first_name: 'Max', last_name: 'Test', skills: 'Python, SQL', work_experience: [{ title: 'Data Engineer', company: 'Initech', start_date: '2020-01', is_current: true, description: 'Built Kafka pipelines.' }] });
  eq('a resume from the profile has its facts', /Data Engineer — Initech \(2020-01 – Present\)/.test(cv) && /Python, SQL/.test(cv), true);
  eq('…and no section the profile does not fill', /EDUCATION|SUMMARY|Kubernetes|object Object/.test(cv), false);
  const t = r.t(cv, '', 'Engineer', 'Acme', ['kafka', 'cobol', 'python', 'java']);
  eq("the job's keywords: yours are used", /Kafka/.test(t.split('SKILLS')[1].split('EXPERIENCE')[0]), true);
  eq('…the ones you do not have are not', /cobol|\bjava\b/i.test(t), false);
}

// Two pages saving the queue at once keep both changes.
{
  const lift = (code, name) => { const l = code.split('\n'), i = l.findIndex((x) => x.startsWith('  function ' + name + '(')); return l.slice(i, l.findIndex((x, k) => k > i && x === '  }') + 1).join('\n'); };
  const diffs = [src, rd('ua-queue.js')].map((c) => lift(c, 'queueDiff'));
  eq('the panel and the job tabs work out changes the same way', diffs[0], diffs[1]);
  const diff = new Function(diffs[0] + '\nreturn queueDiff;')(), apply = new Function(lift(rd('ua-orchestrator.js'), 'applyQueueDiff') + '\nreturn applyQueueDiff;')();
  const cp = (x) => JSON.parse(JSON.stringify(x));
  const start = [{ id: 'a', status: 'applying' }, { id: 'b', status: 'applying' }, { id: 'c', status: 'pending' }];
  const one = cp(start), two = cp(start), panel = cp(start);
  one[0].status = 'done'; two[1].status = 'failed'; two[1].error = 'x'; panel.splice(2, 1); panel.push({ id: 'd', status: 'pending' });
  const store = cp(start);
  for (const now of [one, two, panel]) apply(store, diff(start, now));
  eq('all three changes are kept', store, [{ id: 'a', status: 'done' }, { id: 'b', status: 'failed', error: 'x' }, { id: 'd', status: 'pending' }]);
  const moved = cp(start); moved.unshift(moved.pop()); const s2 = [...cp(start), { id: 'z' }]; apply(s2, diff(start, moved));
  eq('a new order is kept, and a job added meanwhile stays', s2.map((j) => j.id), ['c', 'a', 'b', 'z']);
  eq('nothing changed: nothing to send', diff(start, cp(start)), { set: {}, add: [], gone: [], order: null });
}

// The Gmail feed.
(async () => {
  const mail = rd('ua-mailbox.js'), vm = require('vm');
  const now = new Date().toISOString();
  const E = (n, m, t, s) => `<entry><title>${t}</title><summary>${s}</summary><issued>${now}</issued><author><name>${n}</name><email>${m}</email></author></entry>`;
  const BANK = E('Example Bank', 'alerts@examplebank.test', 'Your Example Bank one-time passcode', 'Your one-time passcode is 739204.');
  const PAY = E('Acme Pay', 'no-reply@acmepay.test', 'Confirm your payment', 'Use security code 111222 to approve the transaction.');
  const ACME = E('Acme Careers', 'no-reply@acme.test', 'Your verification code', 'Your verification code is 482913.');
  const GH = E('Greenhouse', 'no-reply@us.greenhouse-mail.io', 'Security code for your application', 'Copy this security code: 775533.');
  const OTHER = E('Globex Careers', 'jobs@globex.test', 'Your verification code', 'Your verification code is 998877.');
  const ask = async (entries, hosts = ['job-boards.greenhouse.io'], companies = ['Acme']) => {
    const local = { ua_mail_gmail_session: true }, area = (o) => ({ get: (k, cb) => cb(Object.fromEntries([].concat(k).map((y) => [y, o[y]]))), set: (v, cb) => cb && cb(), remove: (k, cb) => cb && cb() });
    let L; const ctx = { console: { log() {} }, URL, URLSearchParams, TextEncoder, Date, setTimeout, chrome: { storage: { local: area(local), session: area({}) }, runtime: { onMessage: { addListener: (f) => { L = f; } } } },
      fetch: async (u) => (/\/u\/0\//.test(u) ? { ok: true, text: async () => `<feed>${entries.join('')}</feed>` } : { ok: false }) };
    ctx.globalThis = ctx; ctx.self = ctx; vm.createContext(ctx); vm.runInContext(mail, ctx);
    return new Promise((r) => L({ type: 'UA_MAIL_FIND_VERIFICATION', hosts, companies, since: Date.now() - 1000 }, { tab: { url: 'https://' + hosts[0] } }, r));
  };
  eq('a bank passcode is never used', (await ask([BANK])).ok, false);
  eq('a payment code from the same name is not used', (await ask([PAY])).ok, false);
  eq("the employer's code is used", (await ask([BANK, OTHER, ACME])).code, '482913');
  eq("the ATS's code is used", (await ask([BANK, GH])).code, '775533');
  eq('two codes from other employers: neither is used', (await ask([OTHER, E('Initech Careers', 'jobs@initech.test', 'Your verification code', 'Your verification code is 113355.')])).ok, false);
  console.log(`v17.93: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
