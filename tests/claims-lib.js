/* v17.92 — the claim rules (degree, licence, citizenship, experience…) lifted
   from ua-enhancement.js, for the sandboxes that build determineYesNo. The
   regex constants are left out: those sandboxes lift every *_RE line already. */
module.exports = (src, manual = {}) => {
  src = src.replace(/\r\n/g, '\n');
  const a = src.indexOf('  /* ── v17.92 claims begin ── */'), b = src.indexOf('  /* ── v17.92 claims end ── */');
  if (a < 0 || b < a) throw new Error('claim rules not found');
  const lines = src.split('\n');
  const fn = (name) => { const i = lines.findIndex((l) => l.startsWith('  function ' + name + '(')); return lines.slice(i, lines.findIndex((l, k) => k > i && l === '  }') + 1).join('\n'); };
  const keys = Object.fromEntries(Object.keys(manual).map((k) => [k.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim(), manual[k]]));
  return `const _manualKeys = ${JSON.stringify(keys)}, _answerBank = _manualKeys;\n${fn('profileRoles')}\n` +
    src.slice(a, b).split('\n').filter((l) => !/^  const [A-Z][A-Z0-9_]*_RE = \/.*\/[a-z]*;$/.test(l)).join('\n');
};
