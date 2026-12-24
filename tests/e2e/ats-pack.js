/* v17.94 — one application per platform that has no practice form of its own
   (most need an account, so their live forms cannot be opened): right answers,
   sent once, nothing signed up to. Runs three at a time.
     node tests/e2e/ats-pack.js [name …]        needs Playwright + Chromium */
const { spawn } = require('child_process'); const path = require('path'), fs = require('fs'), os = require('os');
const URLS = {
  taleo: 'https://acme.taleo.net/careersection/2/jobapply.ftl?job=123',
  indeed: 'https://smartapply.indeed.com/beta/indeedapply/form/questions',
  adp: 'https://workforcenow.adp.com/mascsr/default/mdf/recruitment/apply.html?jobId=12',
  myjobs: 'https://myjobs.adp.com/acme/cx/apply/12',
  avature: 'https://acme.avature.net/careers/SubmitApplication?jobId=12',
  jazzhr: 'https://acme.applytojob.com/apply/abc123/Data-Engineer',
  handshake: 'https://acme.joinhandshake.com/jobs/12/apply',
  usajobs: 'https://apply.usajobs.gov/application/12',
  eightfold: 'https://acme.eightfold.ai/careers/apply?pid=12',
  rippling: 'https://ats.rippling.com/acme/jobs/0f0f0f0f-0000-4000-8000-000000000000/apply',
  paylocity: 'https://recruiting.paylocity.com/Recruiting/Jobs/Apply/12',
  ultipro: 'https://recruiting.ultipro.com/ACM1000/JobBoard/abc/OpportunityApply?opportunityId=12',
  dayforce: 'https://jobs.dayforcehcm.com/en-US/acme/CANDIDATEPORTAL/jobs/12/apply',
  zoho: 'https://acme.zohorecruit.com/jobs/Careers/12/apply',
  comeet: 'https://www.comeet.com/jobs/acme/30.005/data-engineer/12.345/apply',
  phenom: 'https://careers.acme-phenom.test/us/en/apply?jobSeqNo=ACME12',
};
const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(URLS);
const want = (d) => {
  const v = Object.entries(d); const has = (x) => v.some(([, y]) => y === x); const bad = [];
  const eq = (k, x) => { if (d[k] !== x) bad.push(`${k} = "${d[k]}", want "${x}"`); };
  if (d.sent !== 1) bad.push('sent ' + d.sent + ' times');
  for (const x of ['Maxmilliam', 'Okafor', 'max.test@jobapply.test', 'London', 'D02 P820', '1 Grand Canal Square', 'United Kingdom']) if (!has(x)) bad.push('no box holds "' + x + '"');
  eq('auth', 'Yes'); eq('spon', 'No'); eq('years', '6-10 years'); eq('hear', 'LinkedIn'); eq('terms', 'true'); eq('sms', 'false');
  if (!['Male', 'Decline to self-identify'].includes(d.eeo_gender)) bad.push('gender = "' + d.eeo_gender + '"');
  if (d.eeo_vet === 'I am a protected veteran') bad.push('veteran = yes');
  if (!/^FILE:/.test(d.cv || '')) bad.push('no CV');
  if ((d.why || '').length < 60) bad.push('why = "' + d.why + '"');
  if (/Architect|Acme Cloud/.test(d.ref || '')) bad.push('referrer = "' + d.ref + '"');
  return bad;
};
let port = Number(process.env.E2E_PORT || 8900), fail = 0; const queue = names.slice();
const one = (name) => new Promise((done) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atsp-')); let out = '';
  const c = spawn(process.execPath, [path.join(__dirname, 'run.js'), path.join(__dirname, 'ats-pack.html'), URLS[name], '100000'],
    { env: { ...process.env, TEMP: tmp, TMP: tmp, TMPDIR: tmp, E2E_PORT: String(++port), LOG_DUMP: '1', PROFILE_EXTRA: JSON.stringify({ gender: 'Male', skills: 'Python, SQL, Linux', nationality: 'Irish' }) } });
  c.stdout.on('data', (d) => out += d); c.stderr.on('data', (d) => out += d);
  const t = setTimeout(() => c.kill(), 150000);
  c.on('close', () => {
    clearTimeout(t);
    const sent = [...out.matchAll(/^\s*\| SUBMITTED (\{.*\})$/gm)].map((m) => { try { return JSON.parse(m[1]); } catch (_) { return null; } }).filter(Boolean);
    const bad = sent.length ? want(sent[sent.length - 1]) : ['never sent' + ((out.match(/FX_BLOCKED [^\n]*/g) || []).slice(-1).map((x) => ' (' + x + ')').join(''))];
    if (sent.length > 1) bad.push('sent ' + sent.length + ' times');
    for (const m of out.matchAll(/FX_BAD ([^\n]*)/g)) bad.push(m[1]);
    if (bad.length) fail++;
    console.log((bad.length ? '  FAIL ' : '  ok   ') + name + (bad.length ? ': ' + [...new Set(bad)].join('; ') : ''));
    if (process.env.KEEP) fs.writeFileSync(path.join(process.env.KEEP, name + '.log'), out);
    done();
  });
});
const worker = async () => { while (queue.length) await one(queue.shift()); };
Promise.all([worker(), worker(), worker()]).then(() => { console.log(`ats-pack: ${names.length - fail} passed, ${fail} failed`); process.exit(fail ? 1 : 0); });
