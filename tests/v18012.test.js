/* v18.12 — a Workday click presses the cover over THAT button, never the one over the button beside it (30 Dec 2026).
   Usage: node tests/v18012.test.js "<extension dir>" */
const fs = require('fs'), path = require('path');
const src = fs.readFileSync(path.join(process.argv[2] || 'AAAA - Jobright Autofill', 'ua-wd-engine.js'), 'utf8').replace(/\r\n/g, '\n');
const i = src.indexOf('  async function humanClick(el) {'), code = src.slice(i, src.indexOf('\n  }\n', i) + 5);
let fail = 0; const ok = (n, c) => { if (!c) fail++; console.log(`  ${c ? 'ok  ' : 'FAIL'} ${n}`); };
const box = (name, l, t) => ({ name, hits: 0, getBoundingClientRect: () => ({ left: l, top: t, right: l + 100, bottom: t + 20, width: 100, height: 20 }), scrollIntoView() {}, focus() {}, contains(o) { return o === this; }, dispatchEvent(e) { if (e.type === 'click') this.hits++; } });
(async () => {
  const cover = box('cover', 0, 0), signIn = box('signIn', 0, 0), create = box('create', 200, 0), overlay = box('overlay', 0, 0);
  const parent = { querySelector: () => cover, querySelectorAll: () => [cover] };
  [cover, signIn, create].forEach((b) => { b.parentElement = parent; });
  class Ev { constructor(type) { this.type = type; } }
  const click = new Function('document', 'PointerEvent', 'MouseEvent', 'checkAbort', 'sleep', 'sel', 'isVisible', 'qa', code + '\nreturn humanClick;')(
    { elementFromPoint: () => overlay }, Ev, Ev, () => {}, async () => {}, (k) => k, () => true, (s, r) => r.querySelectorAll(s));
  await click(create);
  ok('Create Account, with another tool\'s screen over the page, presses Create Account', create.hits === 1 && cover.hits === 0);
  await click(signIn);
  ok('Sign In still goes through the cover that lies over it', cover.hits === 1 && signIn.hits === 0);
  process.exit(fail ? 1 : 0);
})();
