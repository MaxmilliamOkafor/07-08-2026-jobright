/**
 * Page handlers for every Workday application step, plus the generic filler
 * that answers whatever the tenant added on top.
 */
import {
  DECLINE_RX,
  NeedsHuman,
  buttonByText,
  byAid,
  field,
  humanClick,
  isRequired,
  isVisible,
  labelOf,
  q,
  qa,
  similarity,
  sleep,
  text,
  waitFor,
  waitStable,
} from "./dom.js";
import {
  checkInGroup,
  dateValue,
  fileInputFor,
  kindOf,
  multiselectPick,
  multiselectSelected,
  optionLabel,
  optionsOf,
  promptOptions,
  readValue,
  selectDropdown,
  selectRadio,
  setCheckbox,
  setDate,
  setText,
  uploadFile,
  uploadedFileNames,
  writeValue,
} from "./controls.js";
import { eeoWanted, resolveAnswer } from "./answers.js";
import { addFlag, pace, pickCoverLetter, pickCv, type Ctx } from "./context.js";
import { sel, type AidKey } from "./selectors.js";
import type { EducationEntry, WorkEntry } from "./types.js";
import { ADD_TEXT_RX, DELETE_TEXT_RX } from "./i18n.js";
import { hooks, type OpenQuestion } from "./ohHooks.js";

/* ---------------- helpers ---------------- */

/** Containers this pass already handled, so the generic filler skips them. */
let handled = new WeakSet<HTMLElement>();

function containerOf(el: HTMLElement): HTMLElement {
  return el.closest<HTMLElement>('[data-automation-id^="formField-"]') ?? el;
}

/**
 * When a profile value has no fuzzy match among a localised form's options
 * ("Computer Science" vs "Informatik"), ask the LLM which listed option means
 * the same. Only an option that exists in the list is accepted.
 */
async function translateChoice(ctx: Ctx, c: HTMLElement, value: string): Promise<boolean> {
  // Search-box multiselects can't be enumerated up front, so only enumerable controls qualify.
  if (!ctx.settings.llmAnswers || kindOf(c) === "multiselect") return false;
  const options = (await optionsOf(c)).filter((o) => o && !/^select one$/i.test(o));
  if (!options.length) return false;
  try {
    const reply = await ctx.llm(
      `Pick the option that means the same as the given value (the form may be in another language). Return ONLY JSON {"option": string|null} with the option copied verbatim, or null if none fits.`,
      `VALUE: ${value}
FIELD: ${labelOf(c)}
OPTIONS: ${JSON.stringify(options.slice(0, 150))}`
    );
    const pick = JSON.parse(reply.match(/\{[\s\S]*\}/)?.[0] ?? "{}").option;
    let exact = pick ? options.find((o) => o === pick || similarity(o, pick) >= 0.95) : void 0;
    // A science degree is never an arts one, or the reverse: CrowdStrike got
    // "Master of Science, AI and ML" → "Master of Arts (MA)". Then take the
    // plain "Master's" / "Bachelor's" option if the list has one, else leave it.
    const sci = (s) => /\bscience\b|\b[mb]\.?\s?sc\b|\(m?b?sc?\)|\bm\.?s\.?$|\bb\.?s\.?$|\bms\b|\bbs\b/i.test(s);
    const art = (s) => /\barts?\b|\([mb]\.?a\.?\)|\b[mb]\.?a\.?$/i.test(s) && !/\bbusiness\b|\bmba\b/i.test(s);
    if (exact && ((sci(value) && art(exact) && !sci(exact)) || (art(value) && sci(exact) && !art(exact)))) {
      // Marmon's list had no plain "Master's", so the degree was left blank:
      // a same-level option of the right kind first, then one naming only the level.
      const lvl = /master|\bm\.?sc?\b|\bms\b/i.test(value) ? /\bmaster|\bgraduate\b|\bpost-?graduate\b/i : /bachelor|\bb\.?sc?\b|\bbs\b/i.test(value) ? /\bbachelor|\bundergraduate\b/i : null;
      const right = (o) => sci(value) ? sci(o) && !art(o) : art(o) && !sci(o);
      const plain = (o) => !sci(o) && !art(o) && !/\b(business|mba|education|fine|laws?|engineering|philosophy|public|social|nursing|divinity|music|architecture)\b/i.test(o);
      exact = lvl ? options.find((o) => lvl.test(o) && right(o)) ?? options.find((o) => lvl.test(o) && plain(o)) : void 0;
      if (!exact) { ctx.log(`"${value}": no matching option ("${pick}" is a different degree)`); return false; }
    }
    if (!exact) return false;
    ctx.log(`"${value}" → "${exact}" (translated option)`);
    return writeValue(c, exact);
  } catch {
    return false;
  }
}

/**
 * [ua] Fields a person has typed in or picked from (trusted events only). In assist
 * mode those stay as they are; everything else is the form's own default.
 */
const touched = new WeakSet<HTMLElement>();
if (typeof document !== "undefined") {
  const mark = (e: Event) => {
    if (!e.isTrusted) return;
    const c = (e.target as HTMLElement | null)?.closest?.<HTMLElement>('[data-automation-id^="formField-"]');
    if (c) touched.add(c);
  };
  for (const t of ["keydown", "mousedown", "paste"]) document.addEventListener(t, mark, true);
}

/**
 * [ua] Values a tenant pre-selects that are wrong for you unless you chose them:
 * Country / Territory defaults to "United States of America" on some sites
 * (Workday guide §6), and the phone code and device type follow it.
 */
const TENANT_DEFAULTS = new Set<AidKey>(["country", "phoneCode", "phoneType"]);
/** [ua] Skills already tried on this page (path|skill), so no pass repeats them. */
const skillsTried = new Set<string>();

/** [ua] Same text, different case ("MAXMILLIAM" from a CV parse): never what you meant. */
function caseOnly(a: string, b: string): boolean {
  return a !== b && a.trim().toLowerCase() === b.trim().toLowerCase();
}
async function fill(ctx: Ctx, key: AidKey, value: string | undefined, root: ParentNode = document, force = false): Promise<boolean> {
  const el = field(key, root);
  if (!el) return false;
  const c = containerOf(el);
  handled.add(c);
  if (!value) return false;
  const existing = readValue(kindOf(c) === "none" ? el : c);
  const keep = existing && (touched.has(c) || (!TENANT_DEFAULTS.has(key) && !caseOnly(existing, value)));
  // [ua] Work / education entries: the profile wins over what Workday's CV
  // parser pre-filled (the same job twice, another job's company), unless you
  // edited the field yourself.
  if (force && existing && !touched.has(c) && same(existing, value)) return true;
  if (hooks.keepExisting?.() && keep && !(force && !touched.has(c))) return true;
  await pace(ctx);
  let ok = await writeValue(kindOf(c) === "none" ? el : c, value).catch((e) => {
    if (e instanceof NeedsHuman) return false;
    throw e;
  });
  // Irish / UK county lists say "Co. Dublin" / "County Dublin", not "Dublin" (Intel).
  if (!ok && key === "region" && kindOf(c) === "dropdown") {
    const base = String(value).replace(/^(co\.?|county)\s+/i, "").replace(/\s+county$/i, "");
    for (const v of [base, `Co. ${base}`, `County ${base}`, `${base} County`, `Co ${base}`]) {
      if (v === value) continue;
      if (ok = await writeValue(c, v).catch(() => false)) break;
    }
  }
  if (!ok && ["dropdown", "radio", "checkboxGroup"].includes(kindOf(c))) ok = await translateChoice(ctx, c, value);
  if (!ok) {
    const label = labelOf(c) || key;
    if (isRequired(c)) ctx.flag(label, `Couldn't set "${value}"`);
    else ctx.log(`Skipped optional "${label}" (couldn't set "${value}")`, "warn");
  }
  return ok;
}

function bulletsText(bullets: string[]): string {
  return bullets.map((b) => `• ${b.replace(/^[•\-*]\s*/, "")}`).join("\n");
}

/** Find a section (Work Experience, Education…) by automation id or heading text. */
function section(key: AidKey, heading: RegExp): HTMLElement | null {
  const byId = byAid(key);
  if (byId) return byId;
  const h = qa("h2, h3, h4, legend, [role='heading']").find((e) => isVisible(e) && heading.test(text(e)));
  return h ? h.closest<HTMLElement>("section, fieldset, [role='group'], div[data-automation-id]") ?? h.parentElement : null;
}

/** Repeated blocks in a section: the smallest ancestors that each hold one `anchor` field. */
function blocks(sectionEl: HTMLElement, anchor: AidKey): HTMLElement[] {
  // A field matches both as its formField container and as its input; keep the outermost only.
  const all = qa(sel(anchor), sectionEl).filter(isVisible);
  const anchors = all.filter((a) => !all.some((o) => o !== a && o.contains(a)));
  const count = (el: HTMLElement) => anchors.filter((a) => el.contains(a)).length;
  const out: HTMLElement[] = [];
  for (const a of anchors) {
    let b: HTMLElement = a;
    while (b.parentElement && b.parentElement !== sectionEl && count(b.parentElement) === 1) b = b.parentElement;
    if (!out.includes(b)) out.push(b);
  }
  return out;
}

function addButton(sectionEl: HTMLElement): HTMLElement | null {
  return (
    qa(sel("addButton"), sectionEl).filter(isVisible).pop() ??
    buttonByText(ADD_TEXT_RX, sectionEl)
  );
}

async function ensureBlockCount(ctx: Ctx, sectionEl: HTMLElement, anchor: AidKey, n: number): Promise<HTMLElement[]> {
  let bs = blocks(sectionEl, anchor);
  // Remove extra blocks (e.g. ones the resume parser invented), last first.
  while (bs.length > n) {
    const last = bs[bs.length - 1];
    const del = qa(sel("deleteBlock"), last).find(isVisible) ?? buttonByText(DELETE_TEXT_RX, last);
    if (!del) break;
    await humanClick(del);
    await sleep(300);
    await waitStable(300, 5000);
    bs = blocks(sectionEl, anchor);
  }
  for (let guard = 0; bs.length < n && guard < n + 2; guard++) {
    const add = addButton(sectionEl);
    if (!add) {
      ctx.flag(text(sectionEl.querySelector("h2,h3,h4,legend")) || anchor, "No Add button found");
      break;
    }
    const before = bs.length;
    const grew = () => blocks(sectionEl, anchor).length > before;
    // [ua] Workday re-renders the form when focus leaves a field, which can replace the
    // "Add Another" button between pointerdown and click and swallow the click.
    // Try the synthetic click, then re-find the button and use a native .click().
    await humanClick(add);
    let ok = await waitFor(grew, 2500).then(() => true, () => false);
    for (let attempt = 0; !ok && attempt < 3; attempt++) {
      await waitStable(300, 5000);
      const fresh = addButton(sectionEl);
      if (!fresh) break;
      fresh.scrollIntoView({ block: "center" });
      await sleep(150);
      fresh.click();
      ok = await waitFor(grew, 3500).then(() => true, () => false);
    }
    await waitStable(300, 5000);
    bs = blocks(sectionEl, anchor);
  }
  return bs;
}

/**
 * [oh] Unattended, with no history of this kind in the profile: remove the entries the CV parser
 * left that Workday would reject (a required field empty), rather than stop on them.
 */
async function pruneIncomplete(ctx: Ctx, sectionEl: HTMLElement, anchor: AidKey): Promise<void> {
  for (let guard = 0; guard < 12; guard++) {
    const bad = blocks(sectionEl, anchor)
      .filter((b) => qa('[data-automation-id^="formField-"]', b).some((c) => isVisible(c) && isRequired(c) && kindOf(c) !== "none" && !readValue(c)))
      .pop();
    if (!bad) return;
    const del = qa(sel("deleteBlock"), bad).find(isVisible) ?? buttonByText(DELETE_TEXT_RX, bad);
    if (!del) return;
    const what = qa('[data-automation-id^="formField-"]', bad).map(readValue).find(Boolean) || "untitled";
    ctx.log(`Removed an incomplete entry the CV parser left: ${what.slice(0, 40)}`);
    await humanClick(del);
    await sleep(300);
    await waitStable(300, 5000);
  }
}
function thisMonth() {
  const n = new Date();
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, "0")}`;
}
/**
 * [oh] The most recent role with a start date and no end date is the one you are in now: tick
 * "I currently work here" (Workday then drops the end date it was asking for). Whoever filled
 * the role — this engine, Workday's CV parse or another filler.
 */
async function markCurrentRole(ctx: Ctx, sectionEl: HTMLElement): Promise<void> {
  const first = blocks(sectionEl, "jobTitleF")[0];
  if (!first) return;
  const box = field("currentlyF", first);
  if (!box) {
    // v17.62: no "I currently work here" box on this tenant. Workday then
    // requires To; a current role ends "this month" (shi.wd12: "The field
    // To is required" stopped the engine and the job timed out at 300s).
    const start0 = dateContainer(first, "start");
    const end0 = dateContainer(first, "end");
    if (start0 && readValue(start0) && end0 && !readValue(end0)) {
      handled.add(end0);
      if (await setDate(end0, thisMonth())) ctx.log('Set To to this month on your most recent role (no end date, and this site has no "I currently work here" box)');
      await waitStable(300, 4e3);
    }
    return;
  }
  const c = containerOf(box);
  if (readValue(c) === "true") return;
  const start = dateContainer(first, "start");
  const end = dateContainer(first, "end");
  if (!start || !readValue(start) || (end && readValue(end))) return;
  handled.add(c);
  if (await setCheckbox(c, true)) {
    ctx.log('Ticked "I currently work here" on your most recent role (it has no end date)');
    if (end) handled.add(end);
    await waitStable(300, 4000);
  }
}

function dateContainer(block: HTMLElement, which: "start" | "end"): HTMLElement | null {
  const byId = which === "start" ? field("startDateF", block) : field("endDateF", block);
  if (byId) return containerOf(byId);
  const rx =
    which === "start"
      ? /^(from|start|first year|von|beginn|de$|du|début|desde|inicio|início|da$|dal|inizio|van|begin|od|開始|开始)/iu
      : /^(to|end|last year|graduation|bis|ende|à$|au|fin|hasta|até|término|a$|al|fine|tot|eind|do|終了|结束)/iu;
  return qa('[data-automation-id^="formField-"]', block).find((c) => isVisible(c) && rx.test(labelOf(c)) && kindOf(c) === "date") ?? null;
}

/* ---------------- My Information ---------------- */

/**
 * [ua] The number as Workday wants it beside a Country Phone Code: digits only,
 * without the country code or the trunk 0 ("+353 087 426 1508" → "874261508").
 * Italy (+39) keeps its leading 0, which is part of the number there.
 */
export function nationalNumber(raw: string, countryCode = ""): string {
  const s = String(raw || "").trim();
  const cc = countryCode.replace(/\D/g, "");
  let d = s.replace(/\D/g, "");
  const international = /^(\+|00)/.test(s);
  if (international && s.startsWith("00")) d = d.slice(2);
  if (international && cc && d.startsWith(cc)) d = d.slice(cc.length);
  else if (international) {
    // No code to compare with: drop the code written before the first separator ("+44 7700…").
    const m = s.match(/^\(?(?:\+|00)\s*(\d{1,3})\)?[\s.\-)]/);
    if (m) d = d.slice(m[1].length);
  }
  if (cc !== "39") d = d.replace(/^0+/, "");
  return d;
}

/**
 * [ua] "How Did You Hear About Us?" on tenants with a folder-style list: open the
 * category your source sits in, then the source; failing that, a job board
 * (Workday guide §3/§5: "LinkedIn, else Job Board").
 */
/**
 * [ua] v17.95 (Citi, 25 Dec 2026): "104 Job Board (Taiwan)" was taken for "Job Board".
 * A board named for a country other than yours is not how you heard.
 */
const PLACE_RX = /\b(taiwan|china|hong kong|japan|korea|india|singapore|malaysia|indonesia|philippines|thailand|vietnam|australia|new zealand|canada|usa?|united states|mexico|brazil|argentina|chile|colombia|peru|uk|united kingdom|ireland|germany|france|spain|portugal|italy|netherlands|belgium|luxembourg|switzerland|austria|poland|czech\w*|slovakia|hungary|romania|bulgaria|greece|turkey|israel|uae|dubai|saudi arabia|egypt|south africa|nigeria|kenya|sweden|norway|denmark|finland|iceland|estonia|latvia|lithuania|ukraine|russia|apac|latam|asia|africa|middle east|north america)\b/i;
export function foreignBoard(option: string, home: string): boolean {
  const m = String(option || "").match(/\(([^)]+)\)\s*$/) ?? String(option || "").match(/\s[-–]\s([^-–]+)$/);
  if (!m || !PLACE_RX.test(m[1])) return false;
  const h = String(home || "").trim().toLowerCase();
  return !(h && m[1].toLowerCase().includes(h));
}

async function sourceFallback(ctx: Ctx, c: HTMLElement): Promise<boolean> {
  const src = ctx.profile.answers.source;
  const avoid = (o: string) => foreignBoard(o, ctx.profile.personal.address.country);
  // Your source inside its category first; then a job board, taking "Other" (or its
  // first entry) when the board is itself a folder.
  const paths: [string[], boolean][] = [
    [["Social Media", src], false],
    [["Social Networking", src], false],
    [["Job Board", src], false],
    [["Online Job Board", src], false],
    [["Internet", src], false],
    [["Job Board", "Other"], true],
    [["Online Job Board", "Other"], true],
    [["Job Posting", "Other"], true],
    [["Website", "Other"], true],
    // JLL and others: other names for the same branches, then any "Other".
    [["Social Media Sites", src], false],
    [["Professional Networking Site", src], false],
    [["Online Advertisement", src], false],
    [["Career Site", "Other"], true],
    [["Company Website", "Other"], true],
    [["Other", "Other"], true]
  ];
  /* v17.95 — read the list once and try only the branches it has. Each branch it does not have
     cost a full wait: 15 of them used up the time of a job whose list has no LinkedIn. */
  const top = kindOf(c) === "dropdown" ? [] : await promptOptions(c);
  const has = (name: string) => !top.length || top.length >= 30 || top.some((o) => !avoid(o) && similarity(o, name) >= 0.75);
  for (const [path, fallbackFirst] of paths) {
    if (!has(path[0])) continue;
    if (await multiselectPick(c, path[path.length - 1], { path, min: 0.75, fallbackFirst, avoid })) {
      ctx.log(`How did you hear about us → ${multiselectSelected(c).join(", ") || path.join(" › ")}`);
      return true;
    }
  }
  const listed = kindOf(c) === "dropdown" ? (await optionsOf(c).catch(() => [] as string[])).filter((o) => !avoid(o)) : [];
  for (const v of [`${src} Job Posting`, "Job Board", "Online Job Board", "Social Media", "Internet", "Company Website", "Career Site", "Careers Website", "Other"]) {
    const hit = listed.filter((o) => similarity(o, v) >= 0.75).sort((a, b) => similarity(b, v) - similarity(a, v))[0];
    if (hit && (await selectDropdown(c, hit, 0.95))) return true;
    if (!listed.length && (await selectDropdown(c, v, 0.75))) return true;
  }
  if (top.length) {
    for (const v of ["Company Website", "Career Site", "Careers Website", "Website", "Internet", "Other"]) {
      const hit = top.find((o) => !avoid(o) && similarity(o, v) >= 0.75);
      if (hit && (await multiselectPick(c, hit, { min: 0.95, avoid }))) return true;
    }
    // Nothing close: the first entry that claims nothing untrue (no referral, recruiter, event or foreign board).
    const plain = isRequired(c) ? top.find((o) => !avoid(o) && !/refer|employee|recruit|agency|alumni|event|fair|campus|universit|college|school|contact|previous|internal/i.test(o)) : undefined;
    if (plain && (await multiselectPick(c, plain, { min: 0.95, avoid }))) return true;
  }
  return false;
}

export async function myInformation(ctx: Ctx): Promise<void> {
  const me = ctx.profile.personal;
  const sourceEl = field("source");
  if (sourceEl) {
    const c = containerOf(sourceEl);
    handled.add(c);
    if (!readValue(c) && ctx.profile.answers.source) {
      await pace(ctx);
      const ok = (await multiselectPick(c, ctx.profile.answers.source, { avoid: (o) => foreignBoard(o, me.address.country) })) || (await selectDropdown(c, ctx.profile.answers.source)) || (await sourceFallback(ctx, c));
      if (!ok && isRequired(c)) ctx.flag(labelOf(c) || "How did you hear about us", `No option like "${ctx.profile.answers.source}"`);
    }
  }
  const prev = field("previousWorker");
  if (prev) {
    const c = containerOf(prev);
    handled.add(c);
    if (!readValue(c)) await selectRadio(c, ctx.profile.answers.previouslyWorkedHere || workedHere(ctx.profile.work.map((w) => w.company), location.hostname) ? "Yes" : "No");
  }

  // Country first: it re-renders the address and phone fields.
  if (await fill(ctx, "country", me.address.country)) await waitStable(500, 8000);
  // No name in any profile this engine can read: say so, rather than press on and
  // meet "Given Name(s) is required" (CareSource, GSK, SailPoint, Genpact).
  for (const [k, v, what] of [["firstName", me.firstName, "first name"], ["lastName", me.lastName, "last name"]]) {
    const el = field(k);
    if (el && !v && !readValue(containerOf(el))) ctx.flag(labelOf(containerOf(el)) || what, `Your profile has no ${what} — add it in the extension's Profile (side panel)`);
  }

  await fill(ctx, "firstName", me.firstName);
  await fill(ctx, "lastName", me.lastName);
  if (me.preferredName && me.preferredName !== me.firstName) {
    const box = field("preferredCheck");
    if (box && (await setCheckbox(box, true))) {
      await waitStable(300, 4000);
      await fill(ctx, "preferredFirst", me.preferredName);
    }
  }
  await fill(ctx, "address1", me.address.line1);
  await fill(ctx, "address2", me.address.line2);
  await fill(ctx, "city", me.address.city);
  await fill(ctx, "region", me.address.region);
  await fill(ctx, "postal", me.address.postalCode);

  await fill(ctx, "phoneType", me.phone.deviceType || "Mobile");
  const code = field("phoneCode");
  if (code) {
    const c = containerOf(code);
    handled.add(c);
    const want = me.phone.countryName || me.address.country;
    if (want && !multiselectSelected(c).some((s) => similarity(want, s) >= 0.6)) {
      await pace(ctx);
      const ok = (await multiselectPick(c, want)) || (me.phone.countryCode ? await multiselectPick(c, me.phone.countryCode) : false);
      if (!ok) ctx.flag("Country Phone Code", `No option like "${want}"`);
    }
  }
  await fill(ctx, "phoneNumber", nationalNumber(me.phone.number, me.phone.countryCode));
  const email = field("email");
  if (email && !readValue(containerOf(email))) await fill(ctx, "email", me.email);
}
/** Items in order, without later ones whose key was already seen. */
export function uniqueBy<T>(items: T[], key: (t: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((t) => {
    const k = key(t);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

async function fillWork(ctx: Ctx, block: HTMLElement, w: WorkEntry) {
  await fill(ctx, "jobTitleF", w.title, block, true);
  await fill(ctx, "companyF", w.company, block, true);
  await fill(ctx, "locationF", w.location, block, true);
  const cur = field("currentlyF", block);
  if (cur) {
    handled.add(containerOf(cur));
    await setCheckbox(containerOf(cur), w.current);
    await waitStable(250, 3000);
  }
  const start = dateContainer(block, "start");
  if (start && w.start) {
    handled.add(start);
    if (!sameDate(dateValue(start), w.start) && !await setDate(start, w.start)) ctx.flag(`${w.company} start date`, "Date didn't stick");
  }
  // [ua] An end date before the start date (a CV typo) makes Workday stop with
  // "Must end after start date" on every save; leave the end date out instead.
  const endBeforeStart = !!(w.start && w.end && w.end < w.start);
  if (endBeforeStart) ctx.flag(`${w.company} end date`, `End ${w.end} is before start ${w.start} in your profile: left empty`);
  if (!w.current && w.end && !endBeforeStart) {
    const end = dateContainer(block, "end");
    if (end) {
      handled.add(end);
      if (!sameDate(dateValue(end), w.end) && !await setDate(end, w.end)) ctx.flag(`${w.company} end date`, "Date didn't stick");
    }
  } else if (w.current && !cur) {
    // A current role where the site has no "currently work here" box: To is this month.
    const end = dateContainer(block, "end");
    if (end && !readValue(end)) {
      handled.add(end);
      if (!await setDate(end, thisMonth())) ctx.flag(`${w.company} end date`, "Date didn't stick");
    }
  }
  const bullets = ctx.docs?.tailored?.roles[w.id] ?? w.bullets;
  await fill(ctx, "descriptionF", bulletsText(bullets), block);
}

/* [ua] "Masters" picked "M.P.H. (Master's Public Health)" — the closest text, and
   the wrong degree. A generic level ("Masters", "Master's", "MSc", "Bachelors")
   takes the plain option of that level, or Master/Bachelor of Science, and never
   a specialised one (public health, business administration, fine arts, social
   work, education, law, nursing…). A specific degree is matched as written. */
const SPECIALISED_DEGREE_RX = /\b(m\.?\s?p\.?\s?h|public health|m\.?\s?b\.?\s?a|business admin|m\.?\s?f\.?\s?a|b\.?\s?f\.?\s?a|fine arts|m\.?\s?s\.?\s?w|b\.?\s?s\.?\s?w|social work|m\.?\s?ed\b|b\.?\s?ed\b|of education|m\.?\s?p\.?\s?a|public admin|ll\.?\s?[bm]\b|of laws|m\.?\s?arch|b\.?\s?arch|architecture|m\.?\s?d\b|medicine|m\.?\s?p\.?\s?p|public policy|m\.?\s?div|divinity|m\.?\s?h\.?\s?a|health admin|m\.?\s?s\.?\s?n|b\.?\s?s\.?\s?n|nursing|music|m\.?\s?a\.?\s?t\b|teaching|physical therapy|pharm|dental|veterinar|j\.?\s?d\b|juris)/i;
function degreeLevel(t: string): string {
  const s = t.toLowerCase();
  if (/\b(ph\.?\s?d|doctor|doctorate|d\.?\s?phil)/.test(s)) return "doctor";
  if (/\bmaster|\bm\.?\s?sc?\b|\bm\.?\s?a\b|\bm\.?\s?eng\b|\bm\.?\s?res\b|\bmba\b|\bmph\b|\bm\.?\s?s\.?\b/.test(s)) return "master";
  if (/\bbachelor|\bb\.?\s?sc?\b|\bb\.?\s?a\b|\bb\.?\s?eng\b|\bb\.?\s?s\.?\b|undergraduate/.test(s)) return "bachelor";
  if (/\bassociate/.test(s)) return "associate";
  return "";
}
export function pickDegreeOption(options: string[], wanted: string): string | null {
  const w = String(wanted || "").trim();
  const lvl = degreeLevel(w);
  const generic = /^(master'?s?|masters|bachelor'?s?|bachelors|doctorate|ph\.?\s?d|associate'?s?)(\s+degree)?$/i.test(w) ||
    /^(m\.?\s?sc?|b\.?\s?sc?|m\.?\s?a|b\.?\s?a|m\.?\s?eng|b\.?\s?eng)\.?$/i.test(w);
  if (!lvl || !generic) return null;
  const arts = /^(m|b)\.?\s?a\.?$/i.test(w);
  let best: string | null = null, top = -1;
  for (const o of options) {
    if (degreeLevel(o) !== lvl || SPECIALISED_DEGREE_RX.test(o)) continue;
    const plain = o.replace(/\(.*?\)/g, "").trim();
    let sc = 0;
    if (/^(master|bachelor|doctor|associate)'?s?(\s+degree)?$/i.test(plain) || /'?s degree$/i.test(plain)) sc += 3;
    if (/science|\b[mb]\.?\s?s\.?c?\b/i.test(o)) sc += arts ? 1 : 2;
    if (/\barts?\b|\b[mb]\.?\s?a\b/i.test(o)) sc += arts ? 2 : 0;
    if (sc > top) { top = sc; best = o; }
  }
  return best;
}
/* v17.66 — Workday's "School or University" search box. Your school, found
   by its full name or by its distinctive words ("Derby" for "University of
   Derby") but only ever picked when the result matches the WHOLE name (≥0.8):
   "University of Dundee" is not "University of Derby". Not in the tenant's
   list → its own "Other" / "Not Listed" entry, which is what these forms ask
   for. Never the first result, never a school you did not attend. */
var SCHOOL_FILLER_RX = /^(the|of|and|for|at|in|de|del|la|le|university|universit[yéaà]|universidad|universidade|universität|college|school|institute|institut|instituto|of technology|polytechnic|academy|campus)$/i;
var OTHER_SCHOOL_RX = /^\s*(other|others|not listed|school not listed|institution not listed|university not listed|none of the above|andere|sonstige|autre|otro|outro|altro|overig|inne)\b|\bnot (on the |in the )?list(ed)?\b/i;
function schoolSearchTerms(name) {
  const n = String(name || "").replace(/\(.*?\)/g, " ").replace(/\s+/g, " ").trim();
  if (!n) return [];
  const words = n.split(/[\s,\-–]+/).filter((w) => w.length >= 3 && !SCHOOL_FILLER_RX.test(w));
  const out = [n];
  if (words.length) out.push(words.join(" "));
  if (words.length > 1) out.push(words.sort((a, b) => b.length - a.length)[0]);
  return [...new Set(out)];
}
export async function pickSchool(target: HTMLElement, name: string): Promise<boolean> {
  if (multiselectSelected(target).length) return true;
  if (name && await multiselectPick(target, name, { min: 0.8, strict: true, terms: schoolSearchTerms(name) })) return true;
  for (const term of ["Other", "Not Listed"]) if (await multiselectPick(target, term, { match: (t) => OTHER_SCHOOL_RX.test(t), terms: [term] })) return true;
  return false;
}
/**
 * [ua] v17.95 (Salesforce): a list of short codes (BA, BS, MA, MS, MBA, PhD) takes the
 * exact code for your degree. Fuzzy matching put "MSc" on "BSc"-like neighbours and
 * "Master of Business Administration" on MA. No code fits an MEng: null.
 */
export function pickDegreeCode(options: string[], wanted: string): string | null {
  const codeOf = (o: string) => o.replace(/[.\s]/g, "").toUpperCase();
  const codes = options.filter((o) => /^(B|M)(A|S|SC|BA|ENG|FA|ED)$|^PHD$|^JD$|^MD$|^AA$|^AS$/.test(codeOf(o)));
  if (codes.length < 3) return null;
  const w = String(wanted || "");
  let want: string[] = [];
  if (/\bph\.?\s?d\b|\bd\.?\s?phil\b|doctor of philosophy|^\s*doctorate/i.test(w)) want = ["PHD"];
  else if (/\bm\.?b\.?a\b|master'?s? (of|in) business administration/i.test(w)) want = ["MBA"];
  else if (/\bb\.?b\.?a\b/i.test(w)) want = ["BBA", "BA"];
  else {
    const lvl = degreeLevel(w);
    const L = lvl === "master" ? "M" : lvl === "bachelor" ? "B" : "";
    if (!L) return null;
    if (/engineering\b.*\b(of|in)\b|\bof engineering\b|\b[bm]\.?\s?eng\b/i.test(w)) want = [L + "ENG"];
    else if (/\b(of|in) arts\b|\b[bm]\.?\s?a\b/i.test(w)) want = [L + "A"];
    else if (/science|\b[bm]\.?\s?sc?\b|^\s*(master|bachelor)'?s?(\s+degree)?\s*$/i.test(w)) want = [L + "S", L + "SC"];
  }
  for (const x of want) { const hit = options.find((o) => codeOf(o) === x); if (hit) return hit; }
  return null;
}

async function fillEducation(ctx: Ctx, block: HTMLElement, e: EducationEntry) {
  const school = field("schoolF", block);
  if (school) {
    const c = containerOf(school);
    handled.add(c);
    await pace(ctx);
    const ok = kindOf(c) === "multiselect" ? await pickSchool(c, e.school) : await writeValue(c, e.school);
    if (!ok) ctx.flag(`School: ${e.school}`, "Not in the tenant's school list");
  }
  let degree = e.degree;
  const degEl = field("degreeF", block);
  if (degEl && degree && kindOf(containerOf(degEl)) === "dropdown") {
    const listed = await optionsOf(containerOf(degEl)).catch(() => [] as string[]);
    const pick = pickDegreeCode(listed, degree) ?? pickDegreeOption(listed, degree);
    if (pick) degree = pick;
  }
  await fill(ctx, "degreeF", degree, block);
  const fos = field("fieldF", block);
  if (fos && e.field) {
    const c = containerOf(fos);
    handled.add(c);
    await pace(ctx);
    const ok = await writeValue(c, e.field);
    if (!ok) ctx.log(`Field of study "${e.field}" not in this form's list — left for you`, "warn");
  }
  await fill(ctx, "gpaF", e.gpa, block);
  const start = dateContainer(block, "start");
  if (start && e.start) {
    handled.add(start);
    await setDate(start, e.start);
  }
  const end = dateContainer(block, "end");
  if (end && e.end) {
    handled.add(end);
    await setDate(end, e.end);
  }
}

/** [ua] v17.95 — the whole name anywhere on the page: some tenants draw the uploaded list without
 *  Workday's usual ids, and the cover letter went up a second time on every pass. */
function fileListed(name: string): boolean {
  const n = name.toLowerCase();
  return uploadedFileNames().some((x) => x.toLowerCase().includes(n) || n.includes(x.toLowerCase().trim() || "\0")) || text(document.body).toLowerCase().includes(n);
}

async function uploadDocuments(ctx: Ctx) {
  // Never the extension's own "add a resume" box (#ua-resume-file in its panel):
  // picking it cost 20s per job and added the CV to your resume list again.
  const inputs = [...new Set(qa(sel("fileInput") + ', input[type="file"]').map(fileInputFor))].filter((i) => i && !i.closest('[id^="ua-"], .ua-panel, plasmo-csui'));
  if (!inputs.length) return;
  const cv = pickCv(ctx);
  const cl = pickCoverLetter(ctx);
  const labelFor = (i: HTMLInputElement) => labelOf(containerOf(i)) || text(i.closest("section, fieldset")?.querySelector("h2,h3,h4,legend"));
  const clInput = inputs.find((i) => /cover/i.test(labelFor(i)));
  const cvInput = inputs.find((i) => i !== clInput && /resume|cv|attach/i.test(labelFor(i) + " resume")) ?? inputs[0];

  if (cv && cvInput) {
    const root = cvInput.closest("section, fieldset, [data-automation-id^='formField-']") ?? document;
    const names = uploadedFileNames(root);
    if ((hooks.keepExisting?.() || (hooks.advance && !hooks.advance())) && names.length) {
      handled.add(containerOf(cvInput)); // [oh] assist: a CV already attached (yours) is left as it is
    } else if (!names.some((n) => n.includes(cv.name.slice(0, 12)))) {
      // Remove whatever the resume step / last application left behind.
      for (const del of qa(sel("fileDelete"), root).filter(isVisible)) {
        await humanClick(del);
        await sleep(300);
      }
      ctx.log(`Uploading CV: ${cv.name}`);
      // [ua] v17.91 (21 Dec 2026, Max: "it shouldn't ask me, just resume
      // always"): a slow upload no longer pauses the run. One more look,
      // one more try only when no file shows at all, then on: Workday's own
      // check on Next says whether the CV is really missing.
      let up = await uploadFile(cvInput, cv);
      if (!up) {
        ctx.log("CV upload not confirmed yet, looking again", "warn");
        await sleep(1500);
        up = uploadedFileNames(root).length > 0 || uploadedFileNames().length > 0 || await uploadFile(cvInput, cv);
      }
      if (!up) ctx.log("CV upload still not shown, going on: Workday's check on Next decides", "warn");
      await waitStable(400, 1e4);
    }
    handled.add(containerOf(cvInput));
  } else if (!cv && cvInput && !uploadedFileNames().length) {
    ctx.log("No CV to upload here (side panel / master CV empty), going on: Workday's check on Next decides", "warn");
  }
  if (cl) {
    const target = clInput ?? (cvInput?.multiple ? cvInput : null);
    if (target && !fileListed(cl.name)) {
      ctx.log(`Uploading cover letter: ${cl.name}`);
      await uploadFile(target, cl);
      await waitStable(400, 1e4);
    }
  }
}
/* [ua] Does this Work Experience entry show the profile job w? Title,
   company and from / to are compared (Workday's CV parser pre-fills entries,
   e.g. a second copy of the current job with another job's end date, and
   Workday then refuses the page with "Must end after start date"). */
function workMatches(block, w) {
  const val = (k) => {
    const el = field(k, block);
    return el ? readValue(containerOf(el)) : null;
  };
  for (const [k, want] of [["jobTitleF", w.title], ["companyF", w.company]]) {
    const v = val(k);
    if (want && v !== null && !same(v, want)) return false;
  }
  const start = dateContainer(block, "start");
  if (start && w.start && !sameDate(dateValue(start), w.start)) return false;
  const endBeforeStart = !!(w.start && w.end && w.end < w.start);
  const end = dateContainer(block, "end");
  if (end && !w.current && w.end && !endBeforeStart && isVisible(end) && !sameDate(dateValue(end), w.end)) return false;
  return true;
}
function same(a, b) {
  const n = (s) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  return n(a) === n(b);
}
// "2022-8" / "2022-08" / "2022-08-01" all match "2022-08".
function sameDate(shown, want) {
  const p = (s) => String(s ?? "").split("-").filter(Boolean).slice(0, 2).map((x) => String(Number(x)));
  const a = p(shown), b = p(want);
  return !!a.length && a.length >= b.length && b.every((x, i) => a[i] === x);
}
/** [ua] Workday sometimes re-renders an entry blank after the next one is added:
 *  check each one's anchor field and fill any that came back empty (twice at most). */
async function verifyBlocks<T>(ctx: Ctx, sectionEl: HTMLElement, anchor: AidKey, items: T[], fillFn: (ctx: Ctx, b: HTMLElement, item: T) => Promise<void>): Promise<void> {
  for (let pass = 0; pass < 2; pass++) {
    await waitStable(150, 2000);
    const bs = await ensureBlockCount(ctx, sectionEl, anchor, items.length);
    let fixed = 0;
    for (let i = 0; i < Math.min(bs.length, items.length); i++) {
      const a = field(anchor, bs[i]);
      if (a && readValue(containerOf(a)) && (anchor !== "jobTitleF" || workMatches(bs[i], items[i]))) continue;
      await fillFn(ctx, bs[i], items[i]);
      fixed++;
    }
    if (!fixed) return;
    ctx.log(`Re-filled ${fixed} ${anchor === "jobTitleF" ? "work" : "education"} entr(ies) that came back empty or different from your profile`, "warn");
  }
}
/** "Add up to 10 hard and/or soft skills" → 10; 0 when no limit is stated. */
/** [ua] v17.95 — "Have you previously worked for us?" names nobody: the tenant in the address does. */
export function workedHere(companies: string[], host: string): boolean {
  const words = (x: string) => ` ${x.toLowerCase().replace(/[^a-z0-9&]+/g, " ").trim()} `;
  const t = words(/^([a-z0-9-]+)\.(?:wd\d+\.)?myworkday/i.exec(host)?.[1] ?? "");
  return t.trim().length > 1 && companies.some((c) => c && words(c).trim().length > 1 && (words(c).includes(t) || t.includes(words(c))));
}

export function skillLimit(t: string): number {
  const m = /\b(?:up to|maximum(?: of)?|max\.?|no more than|at most)\s+(\d{1,2})\b[^.]{0,40}\bskills?\b/i.exec(String(t || ""));
  return m ? Number(m[1]) : 0;
}

export async function myExperience(ctx: Ctx): Promise<void> {
  await hooks.beforeExperience?.(); // [oh]
  const p = ctx.profile;

  const work = section("workSection", /work experience|(work|job|career|employment) history|professional experience|berufserfahrung|expérience professionnelle|experiencia (laboral|profesional)|experiência profissional|esperienza (lavorativa|professionale)|werkervaring|doświadczenie zawodowe|職歴|工作经历/iu);
  if (work && p.work.length) {
    const bs = await ensureBlockCount(ctx, work, "jobTitleF", p.work.length);
    for (let i = 0; i < Math.min(bs.length, p.work.length); i++) await fillWork(ctx, bs[i], p.work[i]);
    await verifyBlocks(ctx, work, "jobTitleF", p.work, fillWork);
    ctx.log(`Work experience: ${p.work.length} role(s) filled`);
    await markCurrentRole(ctx, work); // [oh]
  } else if (work) {
    await markCurrentRole(ctx, work); // [oh] before anything is judged incomplete
    if (hooks.autoSubmit?.()) await pruneIncomplete(ctx, work, "jobTitleF"); // [oh]
  }

  const edu = section("eduSection", /^(education|ausbildung|bildung|formation|educación|formación|educação|formação|istruzione|formazione|opleiding|wykształcenie|学歴|教育)/iu);
  if (edu && p.education.length) {
    const anchor: AidKey = q(sel("schoolF"), edu) ? "schoolF" : "degreeF";
    const bs = await ensureBlockCount(ctx, edu, anchor, p.education.length);
    for (let i = 0; i < Math.min(bs.length, p.education.length); i++) await fillEducation(ctx, bs[i], p.education[i]);
    await verifyBlocks(ctx, edu, anchor, p.education, fillEducation);
    ctx.log(`Education: ${p.education.length} entr(ies) filled`);
  } else if (edu && hooks.autoSubmit?.()) {
    await pruneIncomplete(ctx, edu, q(sel("schoolF"), edu) ? "schoolF" : "degreeF"); // [oh]
  }

  const certs = section("certSection", /certification|licen[cs]e|zertifizierung|zertifikat|certificaci|certificaç|certificazion|certificering|certyfikat|資格|证书/iu);
  if (certs && p.certifications.length && q(sel("certNameF"), certs)) {
    const bs = await ensureBlockCount(ctx, certs, "certNameF", p.certifications.length);
    for (let i = 0; i < Math.min(bs.length, p.certifications.length); i++) {
      const c = p.certifications[i];
      await fill(ctx, "certNameF", c.name, bs[i]);
      const dates = qa('[data-automation-id^="formField-"]', bs[i]).filter((x) => kindOf(x) === "date");
      if (dates[0] && c.issued) await setDate(dates[0], c.issued);
      if (dates[1] && c.expires) await setDate(dates[1], c.expires);
    }
  }

  const langs = section("langSection", /^(languages?|sprachen?|langues?|idiomas?|lingue|talen|języki|語学|语言)/iu);
  // [ua] Each language once: the same language twice (from the profile and the
  // CV) made Workday stop with "Duplicate language entries are not allowed".
  // [ua] Each language once: the same language twice (from the profile and the
  // CV) made Workday stop with "Duplicate language entries are not allowed".
  const langList = uniqueBy(p.languages.filter((l) => l && l.language), (l) => l.language.trim().toLowerCase());
  if (langs && langList.length && q(sel("langF"), langs)) {
    const bs = await ensureBlockCount(ctx, langs, "langF", langList.length);
    for (let i = 0; i < Math.min(bs.length, langList.length); i++) {
      const l = langList[i];
      await fill(ctx, "langF", l.language, bs[i]);
      const native = field("nativeF", bs[i]);
      if (native) await setCheckbox(containerOf(native), l.native);
      // Reading / writing / speaking proficiency dropdowns.
      for (const c of qa('[data-automation-id^="formField-"]', bs[i])) {
        if (handled.has(c) || kindOf(c) !== "dropdown" || !/proficien|reading|writing|speaking|comprehension|overall|kenntnis|niveau|nivel|nível|livello|lesen|schreiben|sprechen|lecture|écriture|oral|lectura|escritura|conversación|leitura|escrita|lettura|scrittura|lezen|schrijven|spreken|poziom/iu.test(labelOf(c))) continue;
        handled.add(c);
        await selectDropdown(c, l.native ? "Native" : l.proficiency, 0.5).then((ok) => ok || selectDropdown(c, "Fluent", 0.5)).then((ok) => ok || selectDropdown(c, "Advanced", 0.5));
      }
    }
  }

  const skillsEl = field("skills");
  if (skillsEl) {
    const c = containerOf(skillsEl);
    handled.add(c);
    // [ua] Hard stop at 10, counting skills already in the box, and each skill tried
    // once per page: re-running the list on every pass added skills without end.
    // [ua] v17.95 — "Add up to 5 hard and/or soft skills": the page's own limit, when lower.
    const max = Math.min(10, ctx.settings.maxSkills || 10, skillLimit(text(c.closest('[role="group"], section, fieldset') ?? c)) || 10);
    const list = (ctx.docs?.tailored?.skills ?? p.skills).slice(0, max);
    let added = 0;
    for (const s of list) {
      if (multiselectSelected(c).length >= max) break;
      const key = location.pathname + "|" + s.toLowerCase();
      if (skillsTried.has(key)) continue;
      skillsTried.add(key);
      if (multiselectSelected(c).some((x) => similarity(x, s) >= 0.85)) continue;
      await pace(ctx);
      if (await multiselectPick(c, s, { min: 0.75 })) added++;
    }
    ctx.log(`Skills: ${added} added`);
  }

  await uploadDocuments(ctx);
  // [ua] Each address once ("You can't add duplicate website URLs" when the
  // website and GitHub, or LinkedIn and website, are the same link).

  // [ua] No LinkedIn box on this tenant: LinkedIn goes in Websites, first (Workday guide §3).
  // [ua] Each address once ("You can't add duplicate website URLs" when the
  // website and GitHub, or LinkedIn and website, are the same link).
  const sites = uniqueBy([field("linkedin") ? "" : p.personal.linkedin, p.personal.github, p.personal.website].filter(Boolean) as string[], (u) => u.trim().toLowerCase().replace(/^https?:\/\/(www\.)?/, "").replace(/[/#?]+$/, ""));
  const web = section("webSection", /^(websites?|webseiten?|sites? web|sitios web|sites|siti web|websites?|strony)/iu);
  if (web && sites.length) {
    const bs = await ensureBlockCount(ctx, web, "urlF", sites.length);
    for (let i = 0; i < Math.min(bs.length, sites.length); i++) await fill(ctx, "urlF", sites[i], bs[i]);
  }
  await fill(ctx, "linkedin", p.personal.linkedin);
}

/* ---------------- Resume upload (Autofill with Resume) ---------------- */

export async function resumeUpload(ctx: Ctx): Promise<void> {
  const input = byAid("fileInput") ?? q<HTMLInputElement>('input[type="file"]');
  const cv = pickCv(ctx);
  if (!input) return;
  if (!cv) throw new NeedsHuman("No CV to upload. Attach one for this job in the side panel (or set a master CV), then click Resume.");
  if (!uploadedFileNames().some((n) => n.includes(cv.name.slice(0, 12)))) {
    ctx.log(`Uploading CV for autofill: ${cv.name}`);
    if (!(await uploadFile(input, cv))) throw new NeedsHuman("CV upload didn't confirm. Upload it yourself, then click Resume.");
  }
  // Workday parses the file; give it time before Continue.
  await waitStable(1200, 30000);
}

/* ---------------- Voluntary Disclosures ---------------- */

async function eeo(ctx: Ctx, key: AidKey, pref: string, label: string) {
  const el = field(key);
  if (!el) return;
  const c = containerOf(el);
  handled.add(c);
  if (readValue(c)) return;
  const wanted = eeoWanted(pref);
  await pace(ctx);
  let ok: boolean;
  if (kindOf(c) === "multiselect") {
    ok = false;
    for (const qy of wanted === "decline" ? ["decline", "not wish", "prefer not", "do not want"] : [wanted]) {
      if ((ok = await multiselectPick(c, qy, { min: 0.5 }))) break;
    }
  } else {
    ok = await writeValue(c, wanted);
  }
  if (!ok && isRequired(c)) ctx.flag(label, `Couldn't pick "${wanted === "decline" ? "decline to answer" : wanted}"`);
}

export async function voluntaryDisclosures(ctx: Ctx): Promise<void> {
  const e = ctx.profile.eeo;
  await eeo(ctx, "gender", e.gender, "Gender");
  await eeo(ctx, "hispanic", e.hispanicOrLatino, "Hispanic or Latino");
  await eeo(ctx, "ethnicity", e.ethnicity, "Ethnicity");
  await eeo(ctx, "veteran", e.veteran, "Veteran status");
  const terms = field("agreement");
  if (terms) {
    const c = containerOf(terms);
    handled.add(c);
    if (ctx.settings.consentDisclosureTerms) await setCheckbox(c, true);
    else if (readValue(c) !== "true") ctx.flag("Terms and conditions", "Your consent is required — tick it yourself or allow it once in settings");
  }
}

/* ---------------- Self Identify (disability, CC-305) ---------------- */

export async function selfIdentify(ctx: Ctx): Promise<void> {
  const name = `${ctx.profile.personal.firstName} ${ctx.profile.personal.lastName}`.trim();
  await fill(ctx, "selfIdName", name);
  // [ua] Some tenants give the signature date no automation id on its container.
  const dateEl = field("selfIdDate") ?? q<HTMLElement>('[id$="dateSignedOn-dateSectionMonth-input"], [id$="dateSignedOn-dateSectionYear-input"]');
  if (dateEl) {
    const c = containerOf(dateEl);
    handled.add(c);
    const d = new Date();
    const mm = String(d.getMonth() + 1).padStart(2, "0"), dd = String(d.getDate()).padStart(2, "0"), yyyy = String(d.getFullYear());
    const iso = `${yyyy}-${mm}-${dd}`;
    const seg = (s: AidKey) => (q<HTMLInputElement>(sel(s), c)?.value || "").replace(/^0+/, "");
    const isToday = () => seg("dateMonth") === String(+mm) && (!q(sel("dateDay"), c) || seg("dateDay") === String(+dd)) && seg("dateYear") === yyyy;
    for (let i = 0; i < 2 && !isToday(); i++) await setDate(c, iso);
    if (!isToday()) ctx.flag("Self-identification date", `Couldn't set today's date (${mm}/${dd}/${yyyy})`);
  }
  const dis = field("disability");
  if (dis) {
    const c = containerOf(dis);
    handled.add(c);
    const pref = ctx.profile.eeo.disability;
    // [ua] The CC-305 wording in full, so the closest option is the right one.
    const wanted = pref === "yes" ? "Yes, I have a disability, or have had one in the past" : pref === "no" ? "No, I do not have a disability and have not had one in the past" : "decline";
    // Untick anything already ticked that isn't the saved choice (only one box may be checked).
    for (const b of qa<HTMLInputElement>('input[type="checkbox"], [role="checkbox"]', c)) {
      const on = b.checked || b.getAttribute("aria-checked") === "true";
      const l = optionLabel(b);
      const right = wanted === "decline" ? DECLINE_RX.test(l) : similarity(wanted, l) >= 0.85;
      if (on && !right) await setCheckbox(b, false);
    }
    const ok = (await checkInGroup(c, wanted)) || (await selectRadio(c, wanted));
    if (!ok) ctx.flag("Disability status", "Couldn't select your saved choice");
  }
}

/* ---------------- Generic filler (any page) ---------------- */

export async function genericFill(ctx: Ctx): Promise<void> {
  const containers = qa('[data-automation-id^="formField-"]').filter(isVisible);
  const optionsCache = new Map<HTMLElement, string[]>();
  // [oh] Let the host fetch answers for the whole page in one request first.
  if (hooks.prefetch) {
    const open: OpenQuestion[] = [];
    for (const c of containers) {
      if (handled.has(c) || containers.some((o) => o !== c && o.contains(c) && handled.has(o))) continue;
      const kind = kindOf(c);
      const label = labelOf(c);
      if (kind === "none" || kind === "file" || !label || readValue(c)) continue;
      const options = await optionsOf(c);
      optionsCache.set(c, options);
      open.push({ label, kind, options, required: isRequired(c) });
    }
    if (open.length) await hooks.prefetch(open).catch(() => {});
  }
  for (const c of containers) {
    if (handled.has(c)) continue;
    // Skip containers nested inside one we already handled.
    if (containers.some((o) => o !== c && o.contains(c) && handled.has(o))) continue;
    handled.add(c);
    const kind = kindOf(c);
    if (kind === "none" || kind === "file") continue;
    if (readValue(c)) continue;
    const label = labelOf(c);
    if (!label) continue;
    const required = isRequired(c);
    const options = optionsCache.get(c) ?? (await optionsOf(c));
    const ans = await resolveAnswer(label, kind, options, ctx, ctx.llm);
    if (!ans) {
      if (required) ctx.flag(label, "Needs your answer");
      continue;
    }
    await pace(ctx);
    const ok = await writeValue(c, ans.answer).catch(() => false);
    if (ok) {
      if (ans.source === "llm") ctx.run.llmFilled.push({ label, answer: ans.answer });
      ctx.log(`${label} → ${ans.answer.slice(0, 60)} (${ans.source})`);
    } else if (required) {
      ctx.flag(label, `Couldn't set "${ans.answer.slice(0, 40)}"`);
    }
  }
}

/* ---------------- Review ---------------- */

export function reviewDiff(ctx: Ctx): string[] {
  const body = text(document.body).toLowerCase();
  const p = ctx.profile;
  const expect = [
    p.personal.firstName,
    p.personal.lastName,
    p.personal.email,
    ...p.work.map((w) => w.company),
    ...p.work.map((w) => w.title),
    ...p.education.map((e) => e.school),
  ].filter(Boolean);
  return expect.filter((v) => !body.includes(v.toLowerCase()));
}

export function highlightSubmit(btn: HTMLElement) {
  btn.style.outline = "3px solid #c79a6a";
  btn.style.outlineOffset = "3px";
  btn.scrollIntoView({ block: "center" });
}

/** Re-try an errored field from the error banner link. */
export async function fixFieldFromError(ctx: Ctx, link: HTMLElement): Promise<boolean> {
  await humanClick(link);
  await sleep(300);
  const active = document.activeElement as HTMLElement | null;
  const c = active?.closest<HTMLElement>('[data-automation-id^="formField-"]');
  if (!c) return false;
  handled.delete(c);
  const label = labelOf(c);
  const ans = await resolveAnswer(label, kindOf(c), await optionsOf(c), ctx, ctx.llm);
  if (!ans) {
    addFlag(ctx.run, { label, reason: "Workday reported an error here", page: ctx.page });
    return false;
  }
  return writeValue(c, ans.answer).catch(() => false);
}

/** Forget handled containers (new page, or resuming after the user edited fields). */
export function resetHandled() {
  handled = new WeakSet<HTMLElement>();
}
