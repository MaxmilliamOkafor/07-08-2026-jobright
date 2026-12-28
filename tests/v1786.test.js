/* v17.86 — Okta (Greenhouse), live run with the real profile, 9 Dec 2026.
   Two conflict-of-interest questions fell through to the default Yes:
   relatives / personal relationships at the company or its vendors, and
   outside business activities (advisory, consulting, board roles).

   Usage: node tests/v1786.test.js "<ext dir>" */
'use strict';
const fs = require('fs'), path = require('path');
const EXT = process.argv[2] || path.resolve(__dirname, '../AAAA - Jobright Autofill');
const src = fs.readFileSync(path.join(EXT, 'ua-enhancement.js'), 'utf8');
const eng = fs.readFileSync(path.join(EXT, 'ua-wd-engine.js'), 'utf8');

let pass = 0, fail = 0;
const ok = (c, n) => { if (c) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n); } };
function body(name) {
  const lines = src.split('\n');
  const start = lines.findIndex((l) => new RegExp('^  (async )?function ' + name + '[(]').test(l));
  if (start < 0) throw new Error('missing ' + name);
  const end = lines.findIndex((l, i) => i > start && l === '  }');
  return lines.slice(start, end + 1).join('\n');
}
const reLines = (src.match(/^  const [A-Z][A-Z0-9_]*_RE = \/.*\/[a-z]*;$/gm) || []).join('\n  ');
function locLib() {
  const lines = src.split('\n');
  const a = lines.findIndex((l) => l.startsWith('  const LOC_COUNTRY_ALIASES = {'));
  const b = lines.findIndex((l, i) => i > a && l === '  };');
  const eu = lines.find((l) => l.startsWith('  const LOC_EU = '));
  return lines.slice(a, b + 1).join('\n') + '\n' + eu + '\n' + body('locatedInAnswer');
}
const make = (profile) => {
  const x = {};
  new Function('exports', 'profile', `${reLines}
    const DEFAULTS = { years: '7', country: 'Ireland' }; const _policyProfile = profile;
    ${require('./claims-lib.js')(src)}${body('yearsAnswer')}${body('knockoutPolicy')}${body('workAuthorisationAnswer')}${body('workAuthOptionIndex')}
    ${locLib()}
    ${body('additionalCitizenshipAnswer')}${body('exportFollowUpNA')}${body('packKnockoutNo')}${body('determineYesNo')}
    exports.d = (q) => determineYesNo(q.toLowerCase());`)(x, profile);
  return x.d;
};
const d = make({});
const FAM = 'To the best of your knowledge, do you have any family members / relatives or personal relationships at Okta or at any suppliers, partners, or vendors that have a business relationship with Okta? (For purposes of this question, a "family member / relative or personal relationship" is defined as close personal friends (including sexual and/or romantic relationships), close relatives (spouse, partner, children, cousins, aunts, uncles, nieces, nephews, grandparents or grandchildren), someone who lives in your household, or anyone else with whom you have a close enough personal relationship or connection that it could improperly bias your conduct or decision making or be perceived to be capable of impacting your conduct or decision making.*';
const OBA = 'Do you have any outside business activity(ies) (advisory, consulting, or board roles, or side businesses) that you would continue engaging in or plan to engage in if you joined Okta in this role?*';
ok(d(FAM) === 'no', 'Okta: relatives / personal relationships at Okta or its vendors -> No (was Yes)');
ok(d(OBA) === 'no', 'Okta: outside business activities -> No (was Yes)');
ok(d('Do you have any potential conflicts of interest with this role?') === 'no', 'conflict of interest -> No');
ok(d('Do you have any relatives working at Acme?') === 'no', 'relatives working at the company -> No');
ok(make({ outside_activities: 'Board advisor at X' })(OBA) === 'yes', 'outside activity named in the profile -> Yes');
ok(d('Are you legally authorized to work in the country you reside?*') === 'yes', 'work authorisation still Yes');
ok(d('Do you have experience building relationships with stakeholders at enterprise clients?') !== 'no', 'stakeholder-relationship experience is not a conflict of interest');
console.log(`  v17.86: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
