/**
 * The Workday autopilot state machine (content script):
 *
 *   WAIT_STABLE → DETECT_PAGE → HANDLE → (NEXT → WAIT_TRANSITION → FIX_ERRORS)* → … → REVIEW (stop)
 *
 * State is persisted per tenant so a full page reload (sign-in, session
 * timeout) resumes where it left off. The engine never clicks Submit —
 * unless a host sets hooks.autoSubmit for an unattended run ([oh] marks those
 * additions; see ohHooks.ts).
 */
import { Aborted, NeedsHuman, buttonByText, byAid, humanClick, isVisible, labelOf, qa, setAbort, sleep, text, waitFor, waitStable, within } from "./dom.js";
import { enableTrustedFallback, readValue } from "./controls.js";
import { activeStepName, detectPage, errorMessages, isSubmitButton, jobKeyFor, nextButton, reqIdFromUrl, scrapeJob, tenantHost } from "./detect.js";
import { APPLY_MANUALLY_RX, APPLY_TEXT_RX } from "./i18n.js";
import { handleCreateAccount, handleSignIn } from "./auth.js";
import { addFlag, pickCv, type Ctx } from "./context.js";
import {
  fixFieldFromError,
  genericFill,
  highlightSubmit,
  myExperience,
  myInformation,
  resetHandled,
  resumeUpload,
  reviewDiff,
  selfIdentify,
  voluntaryDisclosures,
} from "./steps.js";
import {
  getDocs,
  getJob,
  getLastJobKey,
  getMasterCv,
  getProfile,
  getRun,
  getWdSettings,
  recordApplication,
  rememberAnswer,
  saveJob,
  saveRun,
} from "./store.js";
import { SENSITIVE_RX } from "./answers.js";
import type { JobPosting, PageKind, RunState } from "./types.js";
import { renderOverlay, setOverlayHandlers } from "./overlay.js";
import { hooks } from "./ohHooks.js";

let active = false;
let submitWatcher: number | undefined;

function newRun(host: string, jobKey: string | null): RunState {
  return {
    tenantHost: host,
    jobKey,
    status: "running",
    page: "unknown",
    attempts: 0,
    done: [],
    flags: [],
    llmFilled: [],
    log: [],
    authAttempts: 0,
    createAttempts: 0,
    updatedAt: Date.now(),
  };
}

function broadcast(run: RunState) {
  chrome.runtime.sendMessage({ type: "wd:progress", state: run }).catch(() => {});
  renderOverlay(run);
}

function notify(title: string, message: string) {
  chrome.runtime.sendMessage({ type: "wd:notify", title, message }).catch(() => {});
}

async function resolveJob(run: RunState): Promise<JobPosting | null> {
  const host = tenantHost();
  const fromPage = scrapeJob();
  if (fromPage) {
    const existing = await getJob(fromPage.key);
    if (!existing) await saveJob(fromPage);
    run.jobKey = fromPage.key;
    return existing ?? fromPage;
  }
  const reqId = reqIdFromUrl();
  const keys = [run.jobKey, reqId ? jobKeyFor(host, reqId) : null, await getLastJobKey(host)].filter(Boolean) as string[];
  for (const k of keys) {
    const j = await getJob(k);
    if (j) {
      run.jobKey = j.key;
      return j;
    }
  }
  return null;
}

async function buildCtx(run: RunState): Promise<Ctx> {
  const [profile, settings, masterCv] = await Promise.all([
    hooks.profile ? hooks.profile() : getProfile(), // [oh]
    hooks.settings ? hooks.settings() : getWdSettings(),
    hooks.masterCv ? hooks.masterCv() : getMasterCv(),
  ]);
  enableTrustedFallback(settings.trustedInputFallback);
  const job = await resolveJob(run);
  const docs = job ? (await getDocs(job.key)) ?? null : null;
  const ctx: Ctx = {
    profile,
    settings,
    job,
    docs,
    masterCv,
    run,
    page: run.page,
    log(msg, level = "info") {
      run.log.push({ at: Date.now(), level, msg });
      broadcast(run);
    },
    flag(label, reason) {
      addFlag(run, { label, reason, page: ctx.page });
      run.log.push({ at: Date.now(), level: "warn", msg: `Needs you: ${label} — ${reason}` });
      broadcast(run);
    },
    async llm(system, prompt) {
      // Capped: an answer that never came held My Information for 2 minutes in silence.
      const r = await within(chrome.runtime.sendMessage({ type: "wd:llm", system, prompt, json: true, maxTokens: 600 }), 2e4);
      if (!r?.ok) throw new Error(r ? r.error : "LLM unavailable or too slow");
      return r.text;
    },
    async save() {
      await saveRun(run);
      broadcast(run);
    },
  };
  return ctx;
}

type StepResult = "next" | "continue" | "stop";

async function clickNext(ctx: Ctx): Promise<StepResult> {
  // A slow Workday page draws its footer late: wait for it rather than give up at once.
  const btn = nextButton() ?? await waitFor(nextButton, 8e3, 250).catch(() => null);
  if (!btn) throw new NeedsHuman("Couldn't find the Next / Save and Continue button.");
  // [ua] v17.82 — Submit on a step that is not Review (a one-step application, or a
  // tenant whose last step has another name): this is the last step. It used to end
  // the run with no word, and the host reported "stopped without finishing".
  // [ua] v17.82 — Submit on a step that is not Review (a one-step application, or a
  // tenant whose last step has another name): this is the last step. It used to end
  // the run with no word, and the host reported "stopped without finishing".
  if (isSubmitButton(btn)) return submitOrHold(ctx, btn);
  const before = `${activeStepName()}|${detectPage()}`;
  await humanClick(btn);
  await sleep(500);
  const outcome = await waitFor(
    () => {
      if (errorMessages().length) return "error";
      const now = `${activeStepName()}|${detectPage()}`;
      return now !== before ? "moved" : null;
    },
    20000,
    200
  ).catch(() => "timeout" as const);

  if (outcome === "moved") return "next";
  ctx.run.attempts++;
  if (outcome === "error") {
    const errs = errorMessages();
    ctx.log(`Workday reported ${errs.length} error(s): ${errs.map((e) => e.text).join(" | ").slice(0, 300)}`, "warn");
    if (ctx.run.attempts > 2) throw new NeedsHuman(`Fix these and click Resume: ${errs.map((e) => e.text).join("; ").slice(0, 400)}`);
    resetHandled();
    for (const e of errs) if (e.el.matches("button, a, [role='button'], li")) await fixFieldFromError(ctx, e.el).catch(() => false);
    return "continue";
  }
  if (ctx.run.attempts > 3) throw new NeedsHuman("The page didn't advance after Next. Check for unanswered fields, then click Resume.");
  return "continue";
}

function requiredFlagsHere(ctx: Ctx) {
  return ctx.run.flags.filter((f) => f.page === ctx.page);
}

/** [oh] Assist mode: the page on screen is filled; Next is yours. */
function pageFilled(ctx: Ctx): StepResult {
  ctx.run.status = "filled";
  ctx.run.pauseReason = undefined;
  ctx.log("Page filled — check it, then continue");
  void ctx.save();
  return "stop";
}
async function fillAndNext(ctx: Ctx, handler?: (c: Ctx) => Promise<void>): Promise<StepResult> {
  // The step bar can say "My Information" before its fields are drawn; filling
  // then found nothing and went straight to looking for Next.
  // [ua] v17.95 — up to 20 s on a slow tenant; a step with only "Add" buttons or an upload box is drawn too.
  await waitFor(() => qa('[data-automation-id^="formField-"], [data-automation-id="Add"], [data-automation-id="add-button"], input[type="file"]').some(isVisible) || qa("button").some((b) => isVisible(b) && /^\s*add( another)?\b/i.test(text(b))), 2e4, 250).catch(() => null);
  if (handler) await handler(ctx);
  await genericFill(ctx);
  await ctx.save();
  const flags = requiredFlagsHere(ctx);
  if (hooks.advance && !hooks.advance() && !flags.length) return pageFilled(ctx); // [oh]
  if (flags.length) {
    const ask = `Answer ${flags.length} field(s) on this page, then click Resume: ${flags.map((f) => f.label).join(", ").slice(0, 300)}`;
    // [ua] v17.91: never stop before trying Next. Workday refuses the page
    // when a field it needs is empty, and the run stops only then. The last
    // step (Submit) still stops first: nothing is sent with fields open.
    const b0 = nextButton();
    if (b0 && isSubmitButton(b0)) throw new NeedsHuman(ask);
    ctx.log(`Going on past ${flags.length} open field(s): ${flags.map((f) => f.label).join(", ").slice(0, 200)}`, "warn");
    try {
      return await clickNext(ctx);
    } catch (e) {
      if (e instanceof NeedsHuman) throw new NeedsHuman(`${e.message} (open: ${flags.map((f) => f.label).join(", ").slice(0, 200)})`);
      throw e;
    }
  }
  return clickNext(ctx);
}

async function waitForExternalDocs(ctx: Ctx) {
  if (!ctx.job || ctx.docs || !ctx.settings.externalAutoRequest || !ctx.settings.externalTailorUrl) return;
  ctx.log("Waiting for your tailoring tool to return documents…");
  const start = Date.now();
  while (Date.now() - start < 90000) {
    const d = await getDocs(ctx.job.key);
    if (d) {
      ctx.docs = d;
      ctx.log(`Documents received (${d.cv.fileName})`);
      return;
    }
    await sleep(1500);
  }
  ctx.log("Tailoring tool didn't respond in 90 s — continuing with the fallback CV", "warn");
}

/** [oh] Pages assist mode fills; on the rest (posting, sign-in, Review…) it does nothing. */
const ASSIST_PAGES: PageKind[] = ["resumeUpload", "myInformation", "myExperience", "questions", "voluntaryDisclosures", "selfIdentify"];

async function handlePage(ctx: Ctx, page: PageKind): Promise<StepResult> {
  if (hooks.advance && !hooks.advance() && !ASSIST_PAGES.includes(page)) return "stop"; // [oh]
  switch (page) {
    case "jobPosting": {
      if (ctx.job) chrome.runtime.sendMessage({ type: "wd:jobCaptured", job: ctx.job }).catch(() => {});
      await waitForExternalDocs(ctx);
      const apply = byAid("applyButton") ?? qa("a, button").find((b) => isVisible(b) && APPLY_TEXT_RX.test(text(b))) ?? null;
      if (!apply) throw new NeedsHuman("No Apply button on this posting (it may be closed).");
      ctx.log(`Applying: ${ctx.job?.title ?? "job"}`);
      await humanClick(apply);
      await waitStable(600);
      return "next";
    }
    case "applyMethod": {
      await waitForExternalDocs(ctx);
      // [ua] Always "Apply Manually" — never "Autofill with Resume" or "Use My Last Application"
      // (Workday's parse of the CV and an old application both bring in wrong data).
      const btn = byAid("applyManually") ?? buttonByText(APPLY_MANUALLY_RX);
      if (!btn) throw new NeedsHuman('Choose "Apply Manually", then click Resume.');
      ctx.log("Apply method: Apply Manually");
      await humanClick(btn);
      await waitStable(600);
      return "next";
    }
    case "signIn":
      await handleSignIn(ctx);
      return "continue";
    case "createAccount":
      await handleCreateAccount(ctx);
      return "continue";
    case "verifyEmail":
      throw new NeedsHuman("Verify your email using the link Workday sent, sign in if asked, then click Resume.");
    case "resumeUpload":
      await resumeUpload(ctx);
      if (hooks.advance && !hooks.advance()) return pageFilled(ctx); // [oh]
      return clickNext(ctx);
    case "myInformation":
      return fillAndNext(ctx, myInformation);
    case "myExperience":
      return fillAndNext(ctx, myExperience);
    case "questions":
      return fillAndNext(ctx);
    case "voluntaryDisclosures":
      return fillAndNext(ctx, voluntaryDisclosures);
    case "selfIdentify":
      return fillAndNext(ctx, selfIdentify);
    case "review": {
      // [ua] v17.95 — the summary is drawn a piece at a time: give it up to 8 s before calling anything missing.
      let missing = reviewDiff(ctx);
      for (let t = 0, same = 0; missing.length && t < 16 && same < 4; t++) {
        await sleep(500);
        const now = reviewDiff(ctx);
        same = now.length === missing.length ? same + 1 : 0; // 2 s with nothing new: it is drawn
        missing = now;
      }
      if (missing.length) ctx.log(`Not visible on Review (check): ${missing.join(", ")}`, "warn");
      if (ctx.run.llmFilled.length) ctx.log(`AI-answered (please check): ${ctx.run.llmFilled.map((x) => x.label).join("; ")}`, "warn");
      const btn = nextButton();
      if (hooks.autoSubmit?.() && btn && isSubmitButton(btn)) return submitApplication(ctx, btn); // [oh]
      return holdForReview(ctx, btn);
    }
    case "submitted":
      await markSubmitted(ctx.run);
      return "stop";
    case "candidateHome": {
      // [ua] v17.95 — signing in (or verifying the email) can land here instead of on the job:
      // go back to this job's application, at most 3 times.
      const posting = String(ctx.job?.url || "").replace(/[?#].*$/, "").replace(/\/apply(\/.*)?$/, "").replace(/\/$/, "");
      const k = `ua-wd-home|${ctx.run.jobKey ?? ""}`;
      const n = Number(sessionStorage.getItem(k) || 0);
      if (/\/job\//.test(posting) && new URL(posting, location.href).host === location.host && n < 3) {
        sessionStorage.setItem(k, String(n + 1));
        await ctx.save();
        ctx.log("On your Workday home page — going back to this job's application");
        location.href = `${posting}/apply/applyManually`;
        await sleep(10000);
        return "stop";
      }
      throw new NeedsHuman("You're on your candidate home page. Open the job (or the draft under My Applications), then click Resume.");
    }
    case "alreadyApplied":
      // [ua] Workday blocks a second application to the same job: nothing to fill, nothing to retry.
      throw new Error("You have already applied for this job (Workday allows one application per job)");
    case "jobGone":
      throw new Error("The job no longer exists — the posting was taken down");
    case "somethingWrong": {
      // [ua] "Something went wrong. Please refresh the page and try again." — refresh, at most twice per job.
      const k = `ua-wd-refresh|${location.pathname}`;
      const n = Number(sessionStorage.getItem(k) || 0);
      if (n >= 2) throw new Error("Workday kept saying \"Something went wrong\" — skipping this job");
      sessionStorage.setItem(k, String(n + 1));
      await ctx.save();
      // [ua] A second time: reopen the posting rather than reload the broken page again.
      const posting = location.href.replace(/\/apply(\/.*)?(\?.*)?$/, "");
      if (n === 1 && posting !== location.href) {
        ctx.log("Workday still says \"Something went wrong\" — reopening the job posting", "warn");
        location.href = posting;
      } else {
        ctx.log("Workday said \"Something went wrong\" — refreshing the page", "warn");
        location.reload();
      }
      await sleep(10000);
      return "stop";
    }
    default: {
      // 22 jobs in one evening paused here: right after signing in (Workday's bar
      // still on "Create Account/Sign In") and on postings whose Apply never
      // opened. The way on is nearly always one of these, in this order.
      ctx.run.attempts++;
      const choice = byAid("applyManually") ?? buttonByText(APPLY_MANUALLY_RX) ?? byAid("useLastApplication");
      if (choice && isVisible(choice)) {
        ctx.log(`Apply method: ${text(choice) || "Apply Manually"}`);
        await humanClick(choice);
        await waitStable(600);
        return "next";
      }
      if (ctx.run.attempts <= 3 && !qa('[data-automation-id^="formField-"]').some(isVisible)) {
        const apply = byAid("applyButton") ?? qa("a, button").find((b) => isVisible(b) && APPLY_TEXT_RX.test(text(b)));
        if (apply && isVisible(apply)) {
          ctx.log("Pressing Apply");
          await humanClick(apply);
          await waitStable(600);
          return "next";
        }
      }
      if (ctx.run.attempts === 8) {
        const url = manualApplyUrl(location.href);
        const k = `ua-wd-manual|${url}`;
        if (url && url !== location.href.replace(/[?#].*$/, "") && !sessionStorage.getItem(k)) {
          sessionStorage.setItem(k, "1");
          ctx.log("Page never became the application — opening it directly (Apply Manually)", "warn");
          await ctx.save();
          location.href = url;
          await sleep(1e4);
          return "stop";
        }
      }
      if (ctx.run.attempts > 12) throw new NeedsHuman("Unrecognised page. Move to the next step yourself, then click Resume.");
      await sleep(1500);
      return "continue";
    }
  }
}
function manualApplyUrl(href) {
  const base = String(href).replace(/[?#].*$/, "").replace(/\/apply(\/.*)?$/, "").replace(/\/$/, "");
  return /\/job\//.test(base) ? `${base}/apply/applyManually` : "";
}
async function loop(run: RunState) {
  if (active) return;
  active = true;
  setAbort(false);
  const ctx = await buildCtx(run);
  try {
    for (let iter = 0; iter < 120; iter++) {
      await waitStable();
      const page = detectPage();
      if (page !== run.page) {
        if (run.page !== "unknown" && !run.done.includes(run.page)) run.done.push(run.page);
        run.page = page;
        run.attempts = 0;
        resetHandled();
        run.flags = run.flags.filter((f) => f.page !== page);
        run.autoTries = 0;
        ctx.log(`Page: ${page}${activeStepName() ? ` (${activeStepName()})` : ""}`);
        hooks.onPage?.(run); // [oh]
      }
      ctx.page = page;
      await ctx.save();
      const r = await handlePage(ctx, page);
      if (r === "stop") return;
    }
    throw new NeedsHuman("Stopped after too many steps — check the page, then click Resume.");
  } catch (err) {
    if (err instanceof Aborted) {
      run.status = "idle";
      run.pauseReason = undefined;
      ctx.log("Stopped");
    } else if (err instanceof NeedsHuman && (run.autoTries || 0) < AUTO_TRIES.length) {
      // [ua] v17.91 (21 Dec 2026, Max: "in general i dont need 'Workday
      // autopilot · Needs you', just resume without needing my manual
      // effort"): no stop waits for a Resume click. The run tries again by
      // itself after a short wait (a slow upload, a late field, a CAPTCHA
      // or email link that clears), a few times on each page.
      const wait = AUTO_TRIES[run.autoTries || 0];
      run.autoTries = (run.autoTries || 0) + 1;
      run.status = "retrying";
      run.pauseReason = err.reason;
      ctx.log(`Trying again by itself in ${Math.round(wait / 1e3)} s (${run.autoTries}/${AUTO_TRIES.length}): ${err.reason}`, "warn");
      await saveRun(run);
      broadcast(run);
      scheduleAutoRetry(wait);
      return;
    } else if (err instanceof NeedsHuman) {
      // Every retry on this page used: the job ends here and the queue moves
      // on. Nothing waits for you.
      run.status = "paused";
      run.pauseReason = `Gave up after ${AUTO_TRIES.length} tries by itself: ${err.reason}`;
      ctx.log(`Gave up on this job, moving on: ${err.reason}`, "warn");
    } else {
      run.status = "error";
      run.pauseReason = (err as Error).message;
      ctx.log(`Error: ${(err as Error).message}`, "error");
    }
    await saveRun(run);
    broadcast(run);
    hooks.onFinish?.(run, run.status === "paused" ? "paused" : run.status === "error" ? "error" : "stopped"); // [oh]
  } finally {
    active = false;
  }
}
var AUTO_TRIES = [5e3, 1e4, 2e4, 3e4, 45e3, 6e4];
var autoRetryTimer;
function scheduleAutoRetry(wait) {
  if (autoRetryTimer) clearTimeout(autoRetryTimer);
  autoRetryTimer = setTimeout(async () => {
    autoRetryTimer = void 0;
    const run = await getRun(tenantHost());
    if (run && run.status === "retrying" && !active) void resumeRun(true);
  }, wait);
}
/** Filled, not sent: Submit is highlighted for you and the host is told "review". */
async function holdForReview(ctx: Ctx, btn: HTMLElement | null): Promise<StepResult> {
  if (btn) highlightSubmit(btn);
  ctx.run.status = "review";
  ctx.run.pauseReason = "Review everything, then click Submit yourself.";
  await ctx.save();
  notify("Workday application ready", `${ctx.job?.title ?? "Application"} is filled — review and click Submit.`);
  watchForSubmission();
  hooks.onFinish?.(ctx.run, "review"); // [oh]
  return "stop";
}

/** [ua] v17.82 — Submit reached on a step other than Review. */
async function submitOrHold(ctx: Ctx, btn: HTMLElement): Promise<StepResult> {
  ctx.log(`Submit is on this step (${ctx.page}) — it is the last one`);
  if (hooks.autoSubmit?.()) return submitApplication(ctx, btn, ctx.page);
  return holdForReview(ctx, btn);
}

/** [oh] Unattended runs: press Submit and wait for Workday's confirmation. */
async function submitApplication(ctx: Ctx, btn: HTMLElement, from: PageKind = "review"): Promise<StepResult> {
  // [ua] v17.88 — Job Genie still tailoring this job's CV and cover letter: wait for it.
  try { if (globalThis.__uaJgWait) await globalThis.__uaJgWait((m) => ctx.log(m)); } catch (_) {}
  ctx.log("Submitting the application");
  await humanClick(btn);
  await sleep(500);
  // [ua] Same failure as "Add Another": Workday can swallow the synthetic click. If the
  // page hasn't moved and shows no errors, re-find Submit and click it natively.
  const moved = () => detectPage() !== from || errorMessages().length > 0;
  if (!(await waitFor(moved, 3000, 200).then(() => true, () => false))) {
    const again = nextButton();
    if (again && isSubmitButton(again)) {
      ctx.log("Submit click didn't register — retrying with a native click", "warn");
      again.click();
      await sleep(500);
    }
  }
  const outcome = await waitFor(() => (detectPage() === "submitted" ? "done" : errorMessages().length ? "error" : null), 30000, 250).catch(
    () => "timeout" as const
  );
  // Gone from Review with no error shown: Workday took it, whatever page it shows next.
  // Off any other step, only Workday's own confirmation counts.
  if (outcome === "done" || (outcome === "timeout" && from === "review" && detectPage() !== "review" && !errorMessages().length)) {
    await markSubmitted(ctx.run);
    return "stop";
  }
  ctx.run.attempts++;
  const errs = errorMessages().map((e) => e.text);
  ctx.log(`Submit didn't go through${errs.length ? `: ${errs.join(" | ").slice(0, 300)}` : " (no confirmation yet)"}`, "warn");
  if (ctx.run.attempts > 2) throw new NeedsHuman(`Submit didn't go through: ${errs.join("; ").slice(0, 400) || "no confirmation from Workday"}`);
  return "continue";
}

async function markSubmitted(run: RunState) {
  if (run.status === "done") return;
  const job = run.jobKey ? await getJob(run.jobKey) : null;
  const docs = run.jobKey ? await getDocs(run.jobKey) : null;
  await recordApplication({
    jobKey: run.jobKey ?? `${run.tenantHost}|unknown`,
    tenantHost: run.tenantHost,
    reqId: job?.reqId ?? "",
    title: job?.title ?? document.title,
    submittedAt: Date.now(),
    cvFile: docs?.cv.fileName,
    coverLetterFile: docs?.coverLetter?.fileName,
    url: job?.url ?? location.href,
  });
  run.status = "done";
  run.pauseReason = undefined;
  run.log.push({ at: Date.now(), level: "info", msg: "Application submitted — logged to your tracker" });
  await saveRun(run);
  broadcast(run);
  notify("Application submitted", job?.title ?? "Workday application");
  hooks.onFinish?.(run, "submitted"); // [oh]
}

function watchForSubmission() {
  if (submitWatcher) return;
  submitWatcher = window.setInterval(async () => {
    if (detectPage() !== "submitted") return;
    window.clearInterval(submitWatcher);
    submitWatcher = undefined;
    const run = await getRun(tenantHost());
    if (run) await markSubmitted(run);
  }, 1500);
}

/* ---------------- public API (content-script messages) ---------------- */

export async function startRun(jobKey?: string | null) {
  const host = tenantHost();
  const run = newRun(host, jobKey ?? null);
  await saveRun(run);
  void loop(run);
  return run;
}
/** Continue after a pause; saves your answers to flagged fields. auto: the run's own retry. */
export async function resumeRun(auto = false) {
  const host = tenantHost();
  const run = await getRun(host) ?? newRun(host, null);
  if (!auto) run.autoTries = 0;
  for (const f of run.flags) {
    const c = qa('[data-automation-id^="formField-"]').find((x) => isVisible(x) && labelOf(x) === f.label);
    const v = c ? readValue(c) : "";
    if (v && !/date|resume|cv|file/i.test(f.label)) {
      await rememberAnswer(f.label, v);
      run.log.push({ at: Date.now(), level: "info", msg: `Saved your answer for "${f.label}"${SENSITIVE_RX.test(f.label) ? " (sensitive — reused only for this exact question)" : ""}` });
    }
  }
  run.flags = [];
  run.status = "running";
  run.pauseReason = undefined;
  run.attempts = 0;
  if (detectPage() === "signIn" || detectPage() === "createAccount") {
    run.authAttempts = 0;
    run.createAttempts = 0;
  }
  resetHandled();
  await saveRun(run);
  void loop(run);
  return run;
}

export async function stopRun() {
  setAbort(true);
  if (autoRetryTimer) { clearTimeout(autoRetryTimer); autoRetryTimer = void 0; }
  const run = await getRun(tenantHost());
  if (run && !active) {
    run.status = "idle";
    await saveRun(run);
    broadcast(run);
  }
}

/** On page load: continue a run interrupted by a reload; watch for submission. */
export async function autoResume() {
  const run = await getRun(tenantHost());
  if (!run) return;
  renderOverlay(run);
  if (run.status === "review") watchForSubmission();
  if (run.status === "retrying") scheduleAutoRetry(Date.now() - run.updatedAt < 30 * 6e4 ? 3e3 : 0);
  if (run.status === "running" && Date.now() - run.updatedAt < 30 * 6e4) {
    await waitStable(800);
    void loop(run);
  }
}

setOverlayHandlers({ resume: () => void resumeRun(), stop: () => void stopRun() });

export function isActive() {
  return active;
}
