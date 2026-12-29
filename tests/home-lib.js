/* v18.05 — the home-city helpers from ua-enhancement.js, put where the sandboxes that lift
   single functions can see them. No page here, so there is no postal address form. */
module.exports = (src) => {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const body = (n) => { const a = lines.findIndex((l) => l.startsWith('  function ' + n + '(')); return a < 0 ? '' : lines.slice(a, lines.findIndex((l, i) => i > a && l === '  }') + 1).join('\n'); };
  const one = (n) => lines.find((l) => l.startsWith('  const ' + n + ' = ')) || '';
  const f = new Function(`const DEFAULTS = { country: 'Ireland' };\n${['IE_SAME_NAME_COUNTIES', 'IE_DUBLIN_TOWNS', 'IE_CITIES'].map(one).join('\n')}\n${['irishCountyFor', 'homeCity', 'isPostalTown'].map(body).join('\n')}\nreturn { homeCity, isPostalTown };`)();
  Object.assign(globalThis, f, { postalForm: () => false, cityBoxAnswer: (p) => f.homeCity(p), _policyProfile: {}, _townSwapped: new WeakSet(), userTouched: () => false, reactSelectControl: () => null });
};
