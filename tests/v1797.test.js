/* v17.97 — only a CV you chose yourself is kept as yours. Job Genie filled every
   upload box on the page, this one included: 38 CVs written for other jobs were
   saved here, and the last one was attached and read for the next forms.
   Usage: node tests/v1797.test.js "<extension dir>" */
const fs = require('fs'), path = require('path');
const src = fs.readFileSync(path.join(process.argv[2], 'ua-enhancement.js'), 'utf8').replace(/\r\n/g, '\n');
let pass = 0, fail = 0;
const eq = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) { pass++; console.log('  ok   ' + n); } else { fail++; console.log(`  FAIL ${n}\n       got  ${JSON.stringify(g)}\n       want ${JSON.stringify(w)}`); } };
const a = src.indexOf("document.getElementById('ua-resume-file')?.addEventListener('change'"), b = src.indexOf('    renderResumes();\n\n    // ---- Profile Import/Export', a);
(async () => {
  let on = null; const added = [];
  new Function('document', 'addResume', 'renderResumes', 'LOG', src.slice(a, b))(
    { getElementById: () => ({ addEventListener: (_, f) => { on = f; } }) }, async (f) => { added.push(f.name); }, () => {}, () => {});
  const box = { files: [{ name: 'Tailored_for_another_job_CV.pdf' }], value: 'x' };
  await on({ isTrusted: false, target: box });
  eq('a file put there by another extension is not kept', added, []);
  eq('and the box is emptied', box.value, '');
  await on({ isTrusted: true, target: { files: [{ name: 'My_CV.pdf' }], value: 'x' } });
  eq('the CV you choose is kept', added, ['My_CV.pdf']);
  console.log(`\n  v17.97: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
