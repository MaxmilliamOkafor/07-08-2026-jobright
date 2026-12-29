/* v18.01 — faults seen on a live Greenhouse form (Fin, 28 Dec 2026): the phone's country
   went to +423, "Please email me about future job openings" stayed open while the report
   said 100%, an answered "Current Location" was reopened on every pass, and the saved CV
   went in while Job Genie was still making this job's.
   Usage: node tests/v18001.test.js "<extension dir>" */
const fs = require('fs'), path = require('path');
const { JSDOM } = require('jsdom');
const src = fs.readFileSync(path.join(process.argv[2], 'ua-enhancement.js'), 'utf8').replace(/\r\n/g, '\n');
require('./home-lib.js')(src);
let pass = 0, fail = 0;
const ok = (n, v) => { if (v) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n); } };
const safe = (f) => { try { return f(); } catch (e) { return 'ERR ' + e.message; } };
const body = (n) => { const m = new RegExp('^  (?:async )?function ' + n + '\\(', 'm').exec(src); if (!m) return ''; const e = src.indexOf('\n  }\n', m.index); return src.slice(m.index, e + 4); };

const prof = safe(() => new Function(body('countryName') + '\n' + body('profileFromJobright') + '\nreturn profileFromJobright;')());
const c = (iso) => safe(() => prof({ personalInfo: {}, location: { country: iso } }).country);
ok('Jobright\'s "IE" is Ireland', c('IE') === 'Ireland');
ok('"GB" and "US" are named too', c('GB') === 'United Kingdom' && c('US') === 'United States');
ok('a country already named stays', c('Ireland') === 'Ireland');

// The option matcher itself, lifted from commitCustomDropdown.
const a = src.indexOf('      pick = real.find(o => norm(comboText(o)) === want)'), b = src.indexOf('      if (!pick) {', a);
const pick = (texts, want) => safe(() => new Function('real', 'want', 'comboText', `const norm = (t) => String(t).replace(/\\s+/g, ' ').trim().toLowerCase(); let pick = null;\n${src.slice(a, b)}\nreturn pick || null;`)(texts, want, (x) => x));
const codes = ['Belgium +32', 'Ireland +353', 'Liechtenstein +423', 'Vietnam +84'];
ok('"ie" is not Liechtenstein', pick(codes, 'ie') === null);
ok('"ireland" is Ireland +353', pick(codes, 'ireland') === 'Ireland +353');
ok('a short word of its own still counts', pick(['Based in the UK', 'Elsewhere'], 'uk') === 'Based in the UK');

const re = /const FUTURE_JOBS_RE = (\/.*\/i);/.exec(src);
const yn = (q) => safe(() => new Function('q', `const FUTURE_JOBS_RE = ${re[1]};\n${body('determineYesNo').split('\n').slice(0, 3).join('\n')}\nreturn 'other'; }\nreturn determineYesNo(q);`)(q));
ok('"email me about future job openings" is No', yn('Please email me about future job openings\n*') === 'no');
ok('"join our talent community" is No', yn('Would you like to join our talent community?') === 'no');
ok('"Email" and "best email to contact you" are left to the other rules', yn('Email*') === 'other' && yn('What is the best email to contact you about this job?') === 'other');

// Required lists: one answered, one open. jsdom has no layout, so visibility is given.
const w = new JSDOM(`<form><div class="select__control" id="loc"><div class="select__single-value">Ireland</div><input aria-required="true"></div>
  <div class="select__control" id="fut"><input aria-required="true"></div><div class="select__control" id="opt"><input></div></form>`).window;
const lab = { loc: 'Current Location*', fut: 'Please email me about future job openings *', opt: 'Website' };
const lbl = (e) => lab[(e.closest('.select__control') || {}).id] || '';
const report = safe(() => new Function('document', 'CSS', 'deepAll', 'isVisible', 'getLabel', 'comboQuestion', 'wdMultiselectHasPick', 'hasFieldValue', 'reactSelectHasValue',
  `const RS_CONTROL_SEL = '[class*="select__control" i]', CHOICE_CONTROL_SEL = 'x-none', CONSENT_CONTROL_SEL = 'x-none'; let _missingEls;
  ${body('isFieldRequired')}\n${body('getMissingRequired')}\n${body('fillReport')}\nreturn fillReport();`)(w.document, w.CSS, (s) => [...w.document.querySelectorAll(s)],
  (e) => !!e && e.tagName !== 'INPUT', lbl, lbl, () => false, () => false, (x) => !!x.querySelector('.select__single-value')));
ok('an open required list is reported', report.missing === 1 && /future job/.test(report.missingLabels[0]));
ok('1 of 2 answered, not 100%', report.total === 2 && report.done === 1 && report.pct === 50);

(async () => {
  // Answered location list: never typed into again.
  const run = async (picked) => {
    const typed = [];
    const box = { value: '', closest: () => ({ textContent: 'Current Location* required' }), matches: () => false, getAttribute: () => 'combobox' };
    await new Function('getProfile', 'locationQuery', 'leverLocation', 'deepAll', 'isVisible', 'isLocationField', 'isSelectSearchBox', 'hasFieldValue', 'locationAccepted', 'getLabel', 'commitAutocomplete', 'sleep', 'DIAG', 'LOG',
      `const _locRetries = new WeakMap(), _locPicked = new WeakSet();\n${body('resolveLocationFields')}\nreturn resolveLocationFields();`)(
      async () => ({}), () => 'Dublin, Ireland', async () => false, () => [box], () => true, () => true, () => true, () => picked, () => false, () => 'Current Location*', async () => { typed.push(1); return true; }, async () => {}, () => {}, () => {});
    return typed.length;
  };
  ok('an answered location list is not reopened', await run(true) === 0);
  ok('an open one is still filled', await run(false) === 1);

  // The CV: Job Genie's when it is making one, the saved one otherwise.
  const cv = async (mode) => {
    let ticks = 0, has = '';
    const attached = () => !!has;
    const inp = { set files(v) { has = 'saved'; }, get files() { return []; } };
    const tailoring = () => mode !== 'off' && ticks < 5;
    const step = async () => { ticks++; if (mode === 'makes' && ticks === 5) has = 'jobgenie'; };
    await new Function('resumeUploadInFlight', 'waitForResumeUpload', 'resumeAlreadyAttached', 'cvUploadedHereRecently', 'cvRequiredErrorShowing', 'resumeFileInputs', 'storedResumeFile', 'DataTransfer', 'fireOnHostChain', 'noteProgress', 'noteCvUploadedHere', 'uploadDropTargets', 'dropFileOn', 'sleep', 'LOG', 'jobGenieTailoring', 'waitForJobGenie', 'JG_WAIT_MAX_MS', 'uploadRefused',
      body('letJobGenieAttachFirst') + '\n' + body('attachResume__impl') + '\nreturn attachResume__impl();')(() => false, async () => {}, attached, () => false, () => false, () => [inp], async () => ({ name: 'saved.pdf' }), class { constructor() { this.items = { add() {} }; this.files = []; } }, () => {}, () => {}, () => {}, () => [], () => false, step, () => {}, tailoring, async () => { while (tailoring()) await step(); return true; }, 1e6, () => false);
    return has;
  };
  ok('Job Genie\'s CV for this job is the one attached', await cv('makes') === 'jobgenie');
  ok('no CV from Job Genie: the saved one goes in', await cv('nothing') === 'saved');
  ok('Job Genie not working: the saved one goes straight in', await cv('off') === 'saved');

  // A file the form refused (Greenhouse, uploader not loaded yet).
  const slot = (err, shown) => { const x = new JSDOM(`<div role="group" class="file-upload"><div class="upload-label upload-label--error">Resume/CV*</div>${shown ? '<p>a.pdf</p>' : ''}<input type="file" id="resume">${err ? '<p id="resume-error" class="helper-text--error">' + err + '</p>' : ''}</div>`).window.document.querySelector('input'); Object.defineProperty(x, 'files', { value: [{ name: 'a.pdf' }] }); return x; };
  const seen = (i) => safe(() => new Function('resumeFileInputs', 'deepAll', 'isCoverLetterSlot', `${body('uploadRefused')}\n${body('resumeAlreadyAttached')}\nreturn resumeAlreadyAttached();`)(() => [i], () => [], () => false));
  ok('a CV the form refused is not "attached"', seen(slot("Resume/CV is required. Cannot read properties of undefined (reading 'uploadFile')")) === false);
  ok('a CV in the box with no complaint is', seen(slot('')) === true);
  ok('and so is one the form shows by name', seen(slot('Cover note is required', true)) === true);
  console.log(`\n  v18.01: ${pass} passed, ${fail} failed`);
  w.close(); process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('  FAIL ' + e.message); process.exit(1); });
