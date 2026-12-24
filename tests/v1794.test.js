/* v17.94 — faults found by running the extension on real application forms
   (every submission blocked) and on one practice form per login-only platform.
   Usage: node tests/v1794.test.js "<ext dir>" */
'use strict';
const fs = require('fs'), path = require('path');
const EXT = process.argv[2] || path.resolve(__dirname, '../AAAA - Jobright Autofill');
const src = fs.readFileSync(path.join(EXT, 'ua-enhancement.js'), 'utf8').replace(/\r\n/g, '\n');
let pass = 0, fail = 0;
const eq = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) pass++; else { fail++; console.log(`  FAIL ${n}\n       got  ${JSON.stringify(g)}\n       want ${JSON.stringify(w)}`); } };
const lines = src.split('\n');
const body = (name) => { const i = lines.findIndex((l) => new RegExp('^  (async )?function ' + name + '\\(').test(l)); if (i < 0) throw new Error(name); return lines.slice(i, lines.findIndex((l, k) => k > i && l === '  }') + 1).join('\n'); };
const O = (...t) => t.map((text) => ({ text }));

// 1. An option is matched by whole words, never by letters inside another word.
const byText = new Function(body('optionByText') + '\nreturn (o, v) => { const h = optionByText(o, v); return h ? h.text : null; };')();
eq('Male is not Female', byText(O('Female', 'Male'), 'Male'), 'Male');
eq('...and no option is better than the wrong one', byText(O('Female', 'Other'), 'Male'), null);
eq('5 is not 15 years', byText(O('15 years', '5 years'), '5'), '5 years');
eq('Master finds Masters degree', byText(O('Bachelors degree', 'Masters degree'), 'Master'), 'Masters degree');

// 2. Regions instead of countries (Jobvite's first page).
const a = src.indexOf('/* ── v17.94 region begin ── */'), b = src.indexOf('/* ── v17.94 region end ── */');
eq('region block present', a > 0 && b > a, true);
const region = new Function(`const DEFAULTS = {}; ${body('claimHas')}\n${src.slice(a, b)}\nreturn (o, l, p) => { const h = regionOption(o, l, p); return h ? h.text : null; };`)();
const JV = O('Europe', 'California', 'All locations except California & Europe'), Q = 'Location of Residence and Language:';
eq('Ireland → Europe', region(JV, Q, { country: 'Ireland' }), 'Europe');
eq('United Kingdom → Europe', region(JV, Q, { country: 'United Kingdom' }), 'Europe');
eq('California → California', region(JV, Q, { country: 'United States', state: 'California' }), 'California');
eq('Texas → all others', region(JV, Q, { country: 'United States', state: 'Texas' }), 'All locations except California & Europe');
eq('India → all others', region(JV, Q, { country: 'India' }), 'All locations except California & Europe');
eq('the UK is not in the EU', region(O('European Union', 'Outside the European Union'), Q, { country: 'United Kingdom' }), 'Outside the European Union');
eq('Ireland is', region(O('European Union', 'Outside the European Union'), Q, { country: 'Ireland' }), 'European Union');
eq('EEA/UK list', region(O('EEA / UK / Switzerland', 'Other'), Q, { country: 'United Kingdom' }), 'EEA / UK / Switzerland');
eq('not a question about where you live', region(JV, 'Favourite market', { country: 'Ireland' }), null);
eq('a plain country list is left to the country rules', region(O('Ireland', 'France'), 'Country', { country: 'Ireland' }), null);

// 3. "Next" that is technically a submit button is a step, not the end.
const step = /const STEP_ONLY_RE = (\/.*\/i);/.exec(src);
const STEP = step && eval(step[1]);
for (const t of ['Next', 'Continue', 'Save and Continue', 'Save & Next', 'Next step', 'Continue to next page']) eq(t + ' is a step', STEP.test(t), true);
for (const t of ['Submit', 'Submit application', 'Continue and submit', 'Review and submit', 'Apply']) eq(t + ' is not a step', STEP.test(t), false);
eq('a step never counts as a submission', /realClick\(stepBtn\);\n\s*return 'next_page';/.test(src), true);

// 4. Newsletter boxes.
const box = (o) => ({ id: '', name: '', placeholder: '', type: 'email', className: '', closest: (s) => /form/.test(s) && !/footer/.test(s) ? o.form || null : (o.footer ? {} : null), ...o });
const isNews = new Function('safeClass', 'getLabel', `const NEWSLETTER_RE = ${/const NEWSLETTER_RE = (\/.*\/i);/.exec(src)[1]};\n${body('isNewsletterBox')}\nreturn isNewsletterBox;`)((e) => e.className || '', (e) => e.label || '');
const form = (n, text) => ({ id: '', textContent: text, getAttribute: () => '', querySelector: () => null, querySelectorAll: () => ({ length: n }) });
eq('a job-alert box is a newsletter', isNews(box({ label: 'Get job alerts and updates', form: form(1, '') })), true);
eq('a footer email box is a newsletter', isNews(box({ label: 'Email', footer: true, form: form(1, '') })), true);
eq('an application that mentions a newsletter is not', isNews(box({ label: 'Email', form: form(12, 'Subscribe to our newsletter') })), false);
eq('no pass can press its button', /if \(inNewsletterForm\(el\)\) \{ LOG\([^\n]*return false; \}/.test(body('realClick')), true);

// 5. Citizenship of the US, however it is worded; permanent residence of a named country.
const reLines = (src.match(/^  const [A-Z][A-Z0-9_]*_RE = \/.*\/[a-z]*;$/gm) || []).join("\n");
const lib = require('./claims-lib.js');
const at = lines.findIndex((l) => l.startsWith('  const LOC_COUNTRY_ALIASES = {'));
const loc = lines.slice(at, lines.findIndex((l, i) => i > at && l === '  };') + 1).join('\n') + '\n' + lines.find((l) => l.startsWith('  const LOC_EU = '));
const claim = (q, p) => new Function('_policyProfile', 'q', `${reLines}\n${loc}\n${lib(src, {})}\nreturn profileClaimAnswer(q, _policyProfile);`)(p, q);
eq('US Citizenship, British', claim('Do you have US Citizenship?', { nationality: 'British' }), 'no');
eq('US Citizenship, American', claim('Do you have US Citizenship?', { nationality: 'American' }), 'yes');
eq('US Citizenship, unknown', claim('Do you have US Citizenship?', {}), 'ask');

eq('Singapore permanent resident, British', claim('Are you a Singapore permanent resident?', { nationality: 'British' }), 'no');
eq('...and it is not read as a right-to-work question', /bpermanent residen\/\.test\(q\) && claimCountry\(q\)/.test(body('workAuthorisationAnswer')), true);

// 6. Focus comes before the value (Pinpoint's phone box wipes itself on focus).
const ns = body('nativeSet');
const f = ns.indexOf("fireOnHostChain(el, ['focus'])"), v = ns.indexOf('setter.call(el, val)'), i = ns.indexOf("fireOnHostChain(el, ['input', 'change'])");
eq('focus, then value, then input', f > 0 && f < v && v < i, true);

// 7. A date drawn as three lists is answered as one date.
const mk = (vals) => { const s = { tagName: 'SELECT', options: ['', ...vals].map((t, k) => ({ text: String(t), value: k ? String(t) : '' })) }; return s; };
const D = mk(Array.from({ length: 31 }, (_, k) => k + 1)), M = mk(['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']), Y = mk([2026, 2027, 2028]);
const group = new Function('document', body('splitDateGroup') + '\nreturn splitDateGroup;')({ body: {} });
const wrap = (list) => { const w = { querySelectorAll: () => list, parentElement: null }; for (const s of list) s.parentElement = w; return w; };
wrap([D, M, Y]);
const g = group(M); eq('day, month and year are told apart', !!g && g.d === D && g.m === M && g.y === Y, true);
const L = mk(['Python', 'Java']); wrap([D, M, L]); eq('three other lists are not a date', group(D), null);

// 8. Optional opt-ins; JazzHR's labels and link.
const mark = new Function('getLabel', body('isMarketingCheckbox') + '\nreturn isMarketingCheckbox;')((e) => e.label);
const cb = (label, name, required) => ({ label, name, id: '', required: !!required, getAttribute: () => null });
eq('SMS consent stays unticked', mark(cb('Teamtailor can use my phone number for recruiting-related communication via SMS.', 'candidate[consent_given_sms]')), true);
eq('future vacancies stay unticked', mark(cb('I consent to being contacted about future vacancies', 'candidate[consent_given_future_jobs]')), true);
eq('the required privacy consent is ticked', mark(cb('I confirm that I have read the Privacy Policy', 'candidate[consent_given]', true)), false);
eq('a label that belongs to another box gives way to the placeholder', /const others = !!\(lbl && lbl\.htmlFor && lbl\.htmlFor !== el\.id && specificPlaceholder/.test(body('getLabel')), true);
eq('a plain link can be the Submit', /a\[id\*="submit" i\]/.test(body('findSubmitControl')), true);

// 9. Forms inside a pop-up; the source question; other languages.
eq('no list is closed with Escape inside a pop-up form', /popupFormAround\(el\)\) \{[\s\S]*?return;\n    \}\n    el\.dispatchEvent/.test(body('escapeList')), true);
eq('and nothing presses Escape on its own', (src.match(/key: 'Escape'/g) || []).length, 3);   // escapeList, Workday's own list, a blocking dialog
const gv = body('guessValue');
const rule = gv.slice(gv.indexOf('    // v17.94 — "How did you first hear'), gv.indexOf('    /* v17.85 — export-control follow-up'));
const early = new Function('label', 'p', `const DEFAULTS = { howHeard: 'LinkedIn' }; ${reLines}\n${loc}\n${lib(src, {})}\nconst l = label.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\\s+/g, ' ').trim();\n${rule}\nreturn null;`);
eq('how did you first hear about this role', early('How did you first hear about this role?*', { current_title: 'Data Engineer' }), 'LinkedIn');
eq('French level from the profile', early('Please indicate your proficiency in French (speaking, reading, writing)', { languages: 'English (native), French (basic)' }), 'basic');
eq('French not in the profile: yours', early('Please indicate your proficiency in French (speaking, reading, writing)', { languages: 'English' }), '');
eq('English is not caught there', early('How do you assess your writing and speaking English skills?', { languages: 'English' }), null);

console.log(`v17.94: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
