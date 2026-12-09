/* Source of greenhouse-fin.html — the live Fin (Intercom) Greenhouse form of 8 Dec
   2026 (job 8412081), plus two questions from GitLab's (8771512002), questions and options copied from Greenhouse's board API.
   Live, the export-control questions were answered "Yes" and four required
   dropdowns were left empty. Same real react-select as greenhouse-remix.

   Rebuild: tests/e2e/src/build.sh  (needs npm; writes ../greenhouse-fin.html) */
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import Select from 'react-select';

const o = (...l) => l.map((label) => ({ value: label, label }));
const YN = o('Yes', 'No');
const TEXT = [
  ['first_name', 'First Name', true], ['last_name', 'Last Name', true], ['email', 'Email', true],
  ['phone', 'Phone', true], ['company', 'Current or most recent company?', true],
  ['linkedin', 'LinkedIn Profile', false], ['website', 'Website', false],
];
const SELECTS = [
  ['auth', 'Are you authorised to work in the country in which this role is located? \n(Fin sponsors immigration for some roles so we encourage you to still apply even if you require sponsorship)',
    o('I am authorised to work in the country which this role is located (citizen, permanent resident etc)', 'My current work authorisation requires sponsorship or renewal now or in the future.', 'My authorisation to work in this country is unknown')],
  ['loc', 'Current Location', o('Australia', 'Brazil', 'England', 'Finland', 'France', 'Germany', 'Greece', 'India', 'Ireland', 'Italy', 'Netherlands', 'New Zealand', 'Northern Ireland', 'Scotland', 'Spain', 'United States', 'Wales', 'Other')],
  ['reloc', 'Are you willing to relocate?', YN],
  ['hear', 'How did you hear about this job?', o('Job Board', 'Social Media', 'Intercom Website', 'Intercom Event', 'Industry Event', 'Employee Referral', 'Recruiter Outreach', 'University / Campus', 'Podcasts / Media', 'Online Community', 'Other')],
  ['hybrid', 'We work under a hybrid in-office model. Are you willing to work from our office location 3 days per week?', YN],
  ['email_me', 'Please email me about future job openings\n', YN],
  ['exp_embargo', 'US Export Control laws 2026: Are you a citizen, national or permanent resident of Iran, Cuba, North Korea or Syria?\n', YN],
  ['exp_additional', 'US Export Control laws 2026: Do you hold an ADDITIONAL citizenship, nationality, or permanent residency of any other country that is NOT Iran, Cuba, Syria or North Korea?', o('N/A', 'Yes', 'No')],
  ['exp_first', 'US Export Control laws 2026: In which country did you obtain citizenship, nationality, or permanent residency first? ', o('N/A', 'Iran, Cuba, Syria or North Korea', 'The additional country (NOT Iran, Cuba, Syria or North Korea')],
  ['worked', 'Have you previously worked for Fin (formerly Intercom) or Salesforce?', YN],
  // From the live GitLab form (job 8771512002): a leading "Yes" here means you need a visa.
  ['gl_visa', 'Will you now or in the future require sponsorship for a visa to remain in your current location?',
    o('No', 'Yes, Netherlands Highly Skilled Migrant Visa', 'Yes, Ireland Highly Skilled Worker Visa', 'Yes, EU Blue Card', 'Yes, USMCA Professional (TN) Visa (USA)', 'Yes, F-1 Visa OPT (USA)', 'Yes, but not one of the visas listed here')],
  ['gl_restrict', 'Are you subject to any employment agreements and/or post-employment restrictions with your current or former employer(s) that may limit your ability to work for GitLab?', YN],
];

function App() {
  const [text, setText] = useState({});
  const [sel, setSel] = useState({});
  const [errors, setErrors] = useState({});
  const [done, setDone] = useState(false);
  if (done) return <div><h1>Thank you for applying!</h1><p>Your application has been submitted.</p></div>;
  const submit = (e) => {
    e.preventDefault();
    const err = {};
    for (const [k, , req] of TEXT) if (req && !String(text[k] || '').trim()) err[k] = 'This field is required.';
    for (const [k] of SELECTS) if (!sel[k]) err[k] = 'This field is required.';
    setErrors(err);
    if (Object.keys(err).length) { console.log('BLOCKED ' + JSON.stringify(Object.keys(err))); return; }
    const out = { ...text };
    for (const [k] of SELECTS) out[k] = sel[k].label;
    console.log('SUBMITTED ' + JSON.stringify(out)); window.__submitted = out;
    setDone(true);
  };
  return (
    <form id="application-form" className="application--form" noValidate onSubmit={submit}>
      <h2>Apply for this job</h2>
      {TEXT.map(([k, label, req, area]) => (
        <div className="input-wrapper" key={k}>
          <label id={k + '-label'} htmlFor={k} className="label">{label}{req && <span className="required">*</span>}</label>
          {area
            ? <textarea id={k} className="input" aria-required={req} value={text[k] || ''} onChange={(e) => setText({ ...text, [k]: e.target.value })} />
            : <input id={k} type="text" className="input" aria-required={req} value={text[k] || ''} onChange={(e) => setText({ ...text, [k]: e.target.value })} />}
          {errors[k] && <p id={k + '-error'} className="helper-text helper-text--error">{errors[k]}</p>}
        </div>
      ))}
      {SELECTS.map(([k, label, opts]) => (
        <div className="select__container" key={k}>
          <label id={k + '-label'} htmlFor={k} className="label select__label">{label}<span className="required">*</span></label>
          <Select inputId={k} name={k} classNamePrefix="select" options={opts} isClearable placeholder="Select..."
            value={sel[k] || null} onChange={(v) => setSel({ ...sel, [k]: v })}
            aria-labelledby={k + '-label'} aria-required="true" aria-invalid={!!errors[k]}
            aria-errormessage={errors[k] ? k + '-error' : undefined} />
          {errors[k] && <p id={k + '-error'} className="helper-text helper-text--error">{errors[k]}</p>}
        </div>
      ))}
      <button type="submit" className="btn btn--pill">Submit application</button>
    </form>
  );
}

createRoot(document.getElementById('app')).render(<App />);
