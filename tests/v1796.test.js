/* v17.96 — names and wording in the text written into forms (Job Genie 3.13.104
   to 3.13.106). Usage: node tests/v1796.test.js "<extension dir>" */
const fs = require('fs'), path = require('path');
const src = fs.readFileSync(path.join(process.argv[2], 'ua-enhancement.js'), 'utf8').replace(/\r\n/g, '\n');
let pass = 0, fail = 0;
const eq = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) { pass++; console.log('  ok   ' + n); } else { fail++; console.log(`  FAIL ${n}\n       got  ${JSON.stringify(g)}\n       want ${JSON.stringify(w)}`); } };
const a = src.indexOf('  const MONTHS_RE = '), b = src.indexOf('  // Your cover letter if you wrote one;', a);
const w = src.slice(src.indexOf('  function whyAnswer('), src.indexOf('  function pageCompanyName('));
const lib = (host, page, co, ti, p) => new Function('location', 'document', '__co', '__ti', '_policyProfile', `const DEFAULTS = { why: 'W' };
  ${src.slice(a, b)}
  function pageJobTitle() { return tidyJobTitle(__ti); } function pageCompanyName() { return tidyEmployer(__co, __ti); }
  ${w}
  return { tidyEmployer, tidyJobTitle, profileCoverText, whyAnswer };`)({ hostname: host }, { body: { innerText: page || '' } }, co, ti, p || {});
const gh = lib('job-boards.greenhouse.io');
console.log('employer names');
for (const [c, t, want] of [
  ['Careers at Eucalyptus', '', 'Eucalyptus'], ['NextRoll Inc.', '', 'NextRoll'], ['Acme, Ltd', '', 'Acme'], ['Stripe Careers', '', 'Stripe'],
  ['Experian Senior Software Engineer', 'Senior Software Engineer - Python', 'Experian'],
  ['Anthropic', 'Engineer', 'Anthropic'], ['SmartJobs', '', 'SmartJobs'], ['Jobs', '', 'Jobs'], ['Working Families', '', 'Working Families'], ['', 'x', ''],
]) eq(`${c || '(none)'} → ${want || '(none)'}`, gh.tidyEmployer(c, t), want);
const wd = (h, c, page) => lib(h + '.myworkdayjobs.com', page).tidyEmployer(c, 'Engineer');
eq('Workday: the brand, not the legal entity', wd('salesforce.wd12', '441 SFDC Ireland Limited'), 'Salesforce');
eq('Workday: as the ad spells it', wd('generalmotors.wd5', 'Generalmotors', 'General Motors builds. General Motors hires. At General Motors, you grow.'), 'General Motors');
eq('Workday: a brand inside the entity', wd('mckesson.wd3', 'MIR McKesson Cork Business Solutions Unlimited Company'), 'McKesson');
eq('Workday: one passing mention changes nothing', wd('initech.wd3', 'Globex Services', 'Globex works with Initech.'), 'Globex Services');
console.log('job titles');
for (const [t, want] of [['Solutions Architect, UK', 'Solutions Architect'], ['Manager, Sales Engineering - United Kingdom', 'Manager, Sales Engineering'], ['Data Engineer (Remote, Ireland)', 'Data Engineer'],
  ['Data Engineering Senior Associate- Finance', 'Data Engineering Senior Associate, Finance'], ['Global Solutions Architect - Cloud', 'Global Solutions Architect - Cloud'], ['Full-Stack Engineer', 'Full-Stack Engineer'], ['Remote', 'Remote']]) eq(`${t} → ${want}`, gh.tidyJobTitle(t), want);
console.log('the text');
const P = { work_experience: [{ title: 'Senior Data Engineer', company: 'Acme', start_date: '2021-03', is_current: true }, { title: 'Data Engineer', company: 'Globex', start_date: '2017-01', end_date: '2021-02' }], skills: 'Python, SQL' };
const c = gh.profileCoverText(P, { company: 'Stripe Inc.', title: 'Data Engineer - Remote' });
eq('role and company as a person writes them', /^I am applying for the Data Engineer role at Stripe\. /.test(c), true);
eq('the job you hold is called current', /currently as Senior Data Engineer at Acme, and before that at Globex\./.test(c), true);
eq('a past one is not', /most recently as Data Engineer at Globex/.test(gh.profileCoverText({ work_experience: [P.work_experience[1]] }, {})), true);
eq('a plain close', /I would welcome a conversation about how I can help Stripe\.$/.test(c), true);
eq('...also without a company', /how I can help\.$/.test(gh.profileCoverText(P, {})), true);
eq('no stock phrase left', /welcome the opportunity to (discuss|contribute)/.test(c + lib('x.com', '', 'Stripe', 'Data Engineer', P).whyAnswer()), false);
eq('"why us" without a title is a sentence about the work', /^The work at Stripe builds directly on my background\./.test(lib('x.com', '', 'Stripe', '', P).whyAnswer()), true);
console.log(`\n  v17.96: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
