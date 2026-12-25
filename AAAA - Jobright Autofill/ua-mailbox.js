/**
 * ua-mailbox.js — read-only mailbox access for ATS email verification.
 *
 * WHY THIS EXISTS
 * ---------------
 * Several ATS put a hard stop in the middle of an application: create an
 * account, then go and click a link (or type a code) that has just been emailed
 * to you. Workday does it per tenant, iCIMS and Taleo do it on some
 * configurations, and ADP does it when it does not recognise your details. A
 * queue running 500 jobs unattended dies at every one of them.
 *
 * This module signs in to Gmail with a READ-ONLY scope, finds the verification
 * message that has just arrived for the employer being applied to, and hands
 * back either the code or the link.
 *
 * SCOPE AND LIMITS — deliberate, and not negotiable in code
 * --------------------------------------------------------
 * These are not squeamishness; each one is what makes it safe to leave running
 * unattended on a real mailbox.
 *
 *   • READ ONLY. gmail.readonly. Nothing here can send, delete, modify, archive
 *     or forward. The scope makes that true at the API level, not just here.
 *   • RECENT ONLY. Every query is bounded to the last few minutes. A
 *     verification mail that arrived yesterday is not the one we are waiting
 *     for, and reaching further back is how you end up reading unrelated mail.
 *   • RELEVANT ONLY. The query is built from the employer and ATS host of the
 *     job in hand. There is no code path that lists the mailbox generally.
 *   • THE LINK MUST LEAD BACK TO THE JOB. A verification link is followed only
 *     when its host matches the ATS or employer we are already applying to.
 *     Inboxes contain phishing; an unattended agent that clicks any link in any
 *     recent mail is a liability. This check is what makes the feature usable
 *     while you are away from the machine.
 *   • MINIMAL RETENTION. The access token lives in chrome.storage.session, so
 *     it dies with the browser session. Message bodies are never stored — the
 *     code or link is extracted and the body is dropped.
 *   • REVOCABLE. Disconnect removes the token from Chrome's cache and from
 *     session storage, and tells Google to revoke it.
 *
 * AUTH
 * ----
 * Two paths, tried in order:
 *   1. chrome.identity.getAuthToken — Chrome manages the token and its refresh,
 *      and there is no client secret anywhere. Requires the user to be signed
 *      into Chrome and the extension ID to be registered as a Chrome-app OAuth
 *      client.
 *   2. chrome.identity.launchWebAuthFlow with PKCE — works when (1) does not
 *      (no Chrome sign-in, or a different provider later). PKCE means no client
 *      secret is needed, which matters because an extension cannot keep one.
 *
 * Setup is in README under "Connecting a mailbox".
 */
'use strict';

(function () {
  const K = {
    TOKEN: 'ua_mail_token',          // session only
    ACCOUNT: 'ua_mail_account',      // which address is connected (local, for the UI)
    ENABLED: 'ua_mail_enabled',
    CLIENT_ID: 'ua_mail_client_id',  // the user's own OAuth client id
    LOG: 'ua_mail_log',
    SESSION_FEED: 'ua_mail_gmail_session',   // opt-in: read codes via the Gmail you are signed in to
  };
  const SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
  const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
  const MAX_AGE_MIN = 15;            // never look further back than this
  const MAX_RESULTS = 10;

  const sess = {
    get: (k) => new Promise((r) => { try { chrome.storage.session.get([k], (d) => { void chrome.runtime.lastError; r(d && d[k]); }); } catch (_) { r(undefined); } }),
    set: (k, v) => new Promise((r) => { try { chrome.storage.session.set({ [k]: v }, () => { void chrome.runtime.lastError; r(); }); } catch (_) { r(); } }),
    del: (k) => new Promise((r) => { try { chrome.storage.session.remove([k], () => { void chrome.runtime.lastError; r(); }); } catch (_) { r(); } }),
  };
  const local = {
    get: (k) => new Promise((r) => { try { chrome.storage.local.get([k], (d) => { void chrome.runtime.lastError; r(d && d[k]); }); } catch (_) { r(undefined); } }),
    set: (k, v) => new Promise((r) => { try { chrome.storage.local.set({ [k]: v }, () => { void chrome.runtime.lastError; r(); }); } catch (_) { r(); } }),
  };

  function log(msg, level) {
    const line = { ts: Date.now(), msg: String(msg).slice(0, 300), level: level || 'info' };
    try { console.log('[UA mail]', line.msg); } catch (_) {}
    local.get(K.LOG).then((prev) => local.set(K.LOG, [...(prev || []), line].slice(-120)));
  }

  /* ── auth ────────────────────────────────────────────────────────────────── */

  function chromeToken(interactive) {
    return new Promise((resolve) => {
      try {
        if (!chrome.identity || !chrome.identity.getAuthToken) return resolve(null);
        chrome.identity.getAuthToken({ interactive: !!interactive, scopes: [SCOPE] }, (t) => {
          void chrome.runtime.lastError;
          resolve(t || null);
        });
      } catch (_) { resolve(null); }
    });
  }

  function b64url(bytes) {
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  async function pkcePair() {
    const v = b64url(crypto.getRandomValues(new Uint8Array(48)));
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v));
    return { verifier: v, challenge: b64url(new Uint8Array(digest)) };
  }

  /* PKCE flow — no client secret, which is the whole point: an extension is a
     public client and cannot keep one. */
  async function webAuthToken() {
    const clientId = await local.get(K.CLIENT_ID);
    if (!clientId) { log('No OAuth client id saved — add one in the Queue Manager to connect a mailbox', 'err'); return null; }
    if (!chrome.identity || !chrome.identity.launchWebAuthFlow) return null;
    const redirect = chrome.identity.getRedirectURL();
    const { verifier, challenge } = await pkcePair();
    const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    auth.searchParams.set('client_id', clientId);
    auth.searchParams.set('response_type', 'code');
    auth.searchParams.set('redirect_uri', redirect);
    auth.searchParams.set('scope', SCOPE);
    auth.searchParams.set('code_challenge', challenge);
    auth.searchParams.set('code_challenge_method', 'S256');
    auth.searchParams.set('prompt', 'consent');
    auth.searchParams.set('access_type', 'online');

    const redirected = await new Promise((resolve) => {
      try {
        chrome.identity.launchWebAuthFlow({ url: auth.toString(), interactive: true }, (u) => {
          void chrome.runtime.lastError; resolve(u || null);
        });
      } catch (_) { resolve(null); }
    });
    if (!redirected) { log('Mailbox sign-in was cancelled', 'warn'); return null; }
    let code = '';
    try { code = new URL(redirected).searchParams.get('code') || ''; } catch (_) {}
    if (!code) return null;

    const body = new URLSearchParams({
      client_id: clientId, code, code_verifier: verifier,
      grant_type: 'authorization_code', redirect_uri: redirect,
    });
    try {
      const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
      });
      const json = await res.json();
      if (json && json.access_token) return json.access_token;
      log('Token exchange failed: ' + (json && (json.error_description || json.error) || 'unknown'), 'err');
    } catch (e) { log('Token exchange error: ' + (e && e.message), 'err'); }
    return null;
  }

  async function getToken(interactive) {
    const cached = await sess.get(K.TOKEN);
    if (cached) return cached;
    let t = await chromeToken(interactive);
    if (!t && interactive) t = await webAuthToken();
    if (t) await sess.set(K.TOKEN, t);
    return t || null;
  }

  async function dropToken() {
    const t = await sess.get(K.TOKEN);
    await sess.del(K.TOKEN);
    if (!t) return;
    try { chrome.identity.removeCachedAuthToken({ token: t }, () => void chrome.runtime.lastError); } catch (_) {}
    // Tell Google as well, so the grant does not outlive the disconnect.
    try { await fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(t), { method: 'POST' }); } catch (_) {}
  }

  async function api(path, token) {
    const res = await fetch(API + path, { headers: { Authorization: 'Bearer ' + token } });
    if (res.status === 401) { await sess.del(K.TOKEN); throw new Error('unauthorized'); }
    if (!res.ok) throw new Error('gmail ' + res.status);
    return res.json();
  }

  /* ── finding the verification message ────────────────────────────────────── */

  /* The query is built from the job in hand and bounded to the last few minutes.
     There is deliberately no way to ask this module for "recent mail" in
     general — every caller must say which employer it is waiting on. */
  function buildQuery(hints) {
    const terms = [];
    const from = [];
    for (const h of (hints && hints.hosts) || []) {
      const d = String(h || '').replace(/^www\./, '').trim();
      if (d) from.push('from:' + d);
    }
    for (const c of (hints && hints.companies) || []) {
      const w = String(c || '').replace(/[^\w .-]/g, '').trim();
      if (w) from.push('from:' + w.split(/\s+/)[0]);
    }
    if (from.length) terms.push('(' + from.join(' OR ') + ')');
    // A password reset you asked for (Workday's "Forgot your password?") is the one other kind.
    if (hints && hints.kind === 'reset') terms.push('(reset OR forgot OR recover OR password OR passwort OR kennwort OR "mot de passe" OR contraseña OR senha OR wachtwoord OR hasło)');
    else terms.push('(verify OR verification OR confirm OR "confirm your email" OR activate OR "one-time" OR code OR bestätigen OR aktivieren OR vérifier OR confirmer OR activer OR verificar OR confirmar OR activar OR verifica OR bevestigen)');
    terms.push('newer_than:1h in:anywhere -in:sent');
    return terms.join(' ');
  }

  function headerOf(payload, name) {
    const hs = (payload && payload.headers) || [];
    const h = hs.find((x) => String(x.name || '').toLowerCase() === name);
    return h ? String(h.value || '') : '';
  }
  function decodeB64Url(data) {
    try {
      const s = String(data || '').replace(/-/g, '+').replace(/_/g, '/');
      return decodeURIComponent(escape(atob(s)));
    } catch (_) { return ''; }
  }
  function collectBody(payload, out) {
    if (!payload) return out;
    if (payload.body && payload.body.data) out.push(decodeB64Url(payload.body.data));
    for (const part of payload.parts || []) collectBody(part, out);
    return out;
  }

  /* The code in a verification email. Digits first ("Your PIN is 482913").
     Then a letters-and-digits code such as Greenhouse's 8-character security
     code ("…into the security code field on your application: bZ7wQm2K"): a
     word of the length the page asks for, after the word "code", that cannot
     be plain English — it has a digit or a capital after its first letter.
     The old single pattern was case-insensitive, so "code expires in 10
     minutes" handed back "expires". */
  const CODE_WORD_RE = /\b(?:code|otp|pin|passcode|token)\b/i;
  const DIGITS_NEAR_RE = /\b(?:code|otp|pin|passcode)\b[^0-9]{0,80}?\b(\d{4,8})\b/i;
  function pickCode(text, len) {
    const t = String(text || '').replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
    const n = Number(len) || 0;
    const d = t.match(DIGITS_NEAR_RE);
    if (d && (!n || d[1].length === n)) return d[1];
    const at = t.search(CODE_WORD_RE);
    if (at >= 0) {
      const after = t.slice(at, at + 400);
      for (const m of after.matchAll(/\b([A-Za-z0-9]{6,10})\b/g)) {
        const w = m[1];
        if (n && w.length !== n) continue;
        if (/\d/.test(w) ? /[A-Za-z]/.test(w) || /^\d+$/.test(w) : /[A-Z]/.test(w.slice(1))) return w;
      }
    }
    if (d) return d[1];
    const bare = t.match(/\b(\d{6})\b/);
    return bare ? bare[1] : null;
  }

  /* A link is only ever offered when its host belongs to the ATS or employer we
     are already on. Inboxes contain phishing, and an unattended agent that opens
     any link in any recent mail is a liability. */
  /* v17.95 — every Workday employer mails from the same myworkday.com, so the
     employer is the first part of the link's host (citi.wd5.myworkdayjobs.com).
     Another employer's link or code is never this job's. */
  const wdTenant = (host) => { const m = /^([a-z0-9_-]+)(?:\.wd\d+)?\.myworkday(?:jobs|site)\.com$/i.exec(String(host || '')); return m && !/^(wd\d+|www)$/i.test(m[1]) ? m[1].toLowerCase() : ''; };
  function urlsIn(text) { return (String(text || '').match(/https?:\/\/[^\s"'<>)\]]+/g) || []).map((u) => u.replace(/&amp;/g, '&').replace(/[.,;:!]+$/, '')); }
  function otherEmployer(text, hosts) {
    const want = (hosts || []).map(wdTenant).filter(Boolean);
    if (!want.length) return false;
    const seen = urlsIn(text).map((u) => { try { return wdTenant(new URL(u).hostname); } catch (_) { return ''; } }).filter(Boolean);
    return seen.length > 0 && !seen.some((t) => want.includes(t));
  }
  const RESET_LINK_RE = /reset|password|passwd|recover|forgot/i;
  function pickLink(text, hosts, kind) {
    const urls = urlsIn(text);
    const wantTenant = (hosts || []).map(wdTenant).filter(Boolean);
    const allow = (hosts || []).map((h) => String(h || '').replace(/^www\./, '').toLowerCase()).filter(Boolean);
    for (const raw of urls) {
      let u;
      try { u = new URL(raw); } catch (_) { continue; }
      if (u.protocol !== 'https:') continue;
      const host = u.hostname.replace(/^www\./, '').toLowerCase();
      const ok = allow.some((a) => host === a || host.endsWith('.' + a) || a.endsWith('.' + host));
      if (!ok) continue;
      if (wantTenant.length && wdTenant(host) && !wantTenant.includes(wdTenant(host))) continue;
      const path = u.pathname + u.search;
      if (kind !== 'reset' && RESET_LINK_RE.test(path) && !/verif|confirm|activat/i.test(path)) continue;   // a reset link is not a verification
      if (kind === 'reset' && /verif|confirm|activat/i.test(path) && !RESET_LINK_RE.test(path)) continue;
      if (!(kind === 'reset' ? /reset|password|token|recover/i : /verify|confirm|activate|token|validate|account|register/i).test(raw)) continue;
      return raw;
    }
    return null;
  }

  async function findVerification(hints) {
    const token = await getToken(false);
    if (!token) return { ok: false, reason: 'not-connected' };
    const q = buildQuery(hints);
    let list;
    try { list = await api('/messages?maxResults=' + MAX_RESULTS + '&q=' + encodeURIComponent(q), token); }
    catch (e) { return { ok: false, reason: String(e.message || e) }; }
    const ids = ((list && list.messages) || []).map((m) => m.id);
    if (!ids.length) return { ok: false, reason: 'no-message' };

    /* The caller says when the wall appeared. Anything older is the code for a
       PREVIOUS job — Oracle tenants all mail from the same sender, so a second
       Oracle job in the same quarter-hour was handed the first job's PIN. */
    const since = Number(hints && hints.since) || 0;
    const cutoff = Math.max(Date.now() - MAX_AGE_MIN * 60000, since);
    for (const id of ids) {
      let msg;
      try { msg = await api('/messages/' + id + '?format=full', token); } catch (_) { continue; }
      if (Number(msg.internalDate || 0) < cutoff) continue;      // too old to be ours
      const subject = headerOf(msg.payload, 'subject');
      const body = collectBody(msg.payload, []).join('\n');
      const haystack = subject + '\n' + body;
      if (otherEmployer(haystack, hints && hints.hosts)) continue;
      const link = pickLink(haystack, hints && hints.hosts, hints && hints.kind);
      // A reset is only ever a link; a "code" in a reset mail is not ours to type anywhere.
      const code = hints && hints.kind === 'reset' ? null : pickCode(haystack, hints && hints.len);
      if (link || code) {
        log(`Verification mail found for ${(hints && hints.hosts || []).join(', ') || 'this job'} — ${link ? 'link' : 'code'}`);
        // The body itself is deliberately not returned or stored.
        return { ok: true, code: code || null, link: link || null, subject: subject.slice(0, 140) };
      }
    }
    return { ok: false, reason: 'no-code' };
  }


  /* ── SECOND SOURCE: THE GMAIL YOU ARE ALREADY SIGNED IN TO ─────────────────
     The API route above needs a Google OAuth client ID, which is a real hurdle.
     But you are normally signed in to Gmail in this same browser, and Gmail
     publishes your unread inbox as a small feed (mail.google.com/mail/feed/atom
     — what Gmail-notifier extensions read): each entry has the subject, sender,
     time and the opening text. A verification email's opening text carries its
     code ("…confirm your identity on our careers site: 968134"), so the code can
     be read from the feed with nothing to set up.
     Same limits as the API route: opt-in (one tick in the Queue Manager),
     read-only, only entries that arrived after the code was requested, only
     ones that read like a verification email, and nothing is kept. */
  const FEED_LABELS = ['', '%5Esq_ig_i_notification'];   // the inbox, and Gmail's "Updates" tab
  const VERIFY_WORDS_RE = /verif|confirm|identity|one.?time|passcode|security code|your code|code requested|pin\b|otp\b|sign.?in code|log.?in code/i;
  const xmlText = (s) => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/\s+/g, ' ').trim();
  const tag = (block, name) => { const m = block.match(new RegExp('<' + name + '\\b[^>]*>([\\s\\S]*?)</' + name + '>', 'i')); return m ? xmlText(m[1]) : ''; };
  function parseAtom(xml) {
    const out = [];
    for (const m of String(xml || '').matchAll(/<entry\b[\s\S]*?<\/entry>/gi)) {
      const b = m[0];
      const author = (b.match(/<author\b[\s\S]*?<\/author>/i) || [''])[0];
      out.push({ title: tag(b, 'title'), summary: tag(b, 'summary'), issued: Date.parse(tag(b, 'issued') || tag(b, 'modified')) || 0,
        from: (tag(author, 'name') + ' ' + tag(author, 'email')).trim() });
    }
    return out;
  }
  /* v17.93 — whose code is it? A code is used only when the email is from this
     employer or its ATS, or is plainly about an application. The newest code
     from anyone used to do, so a bank's passcode could be typed into a form. */
  const RECRUITING_RE = /\b(careers?|candidates?|recruit\w*|talent|hiring|human resources|job (application|alert)s?|(your|an) application|applying)\b|@[\w.-]*(myworkday|greenhouse-mail|greenhouse|icims|smartrecruiters|ashbyhq|lever|workablemail|workable|successfactors|taleo|jobvite|avature|oraclecloud|workflow\.mail)[\w.-]*/i;
  const MONEY_CODE_RE = /\b(purchase|payment|transactions?|transfer|withdrawal|payee|online banking|mobile banking|credit card|debit card|card ending|account ending|sign.?in to (online|mobile) bank\w*|wallet)\b/i;
  const WEAK_TOKEN_RE = /^(www|com|net|org|io|ai|co|eu|uk|us|jobs?|careers?|career|apply|app|application|board|boards|portal|secure|login|auth|hire|hiring|recruiting|talent|oraclecloud|oracle|fa|ocs|myworkdayjobs|myworkday|wd\d+|the|and|group|inc|ltd|llc|plc|gmbh|corp|corporation|company|limited|bank|global|international|technology|technologies|services|solutions|systems|software|digital|mail|email)$/;
  function codeOwner(e, tokens) {
    const text = e.title + ' ' + e.summary, hay = (e.from + ' ' + text).toLowerCase();
    const about = RECRUITING_RE.test(e.from + ' ' + text);
    if (MONEY_CODE_RE.test(text) && !about) return '';
    if ([...tokens].some((t) => new RegExp('(^|[^a-z0-9])' + t + (t.length > 4 ? '' : '(?![a-z0-9])')).test(hay))) return 'employer';
    return about ? 'recruiting' : '';
  }
  async function findViaGmailSession(hints) {
    const since = Number(hints && hints.since) || 0;
    const cutoff = Math.max(Date.now() - MAX_AGE_MIN * 60000, since - 60000);
    // Words that tie an email to THIS employer: host labels and company names.
    const tokens = new Set();
    for (const h of (hints && hints.hosts) || []) for (const w of String(h).toLowerCase().split(/[^a-z0-9]+/)) if (w.length > 2 && !WEAK_TOKEN_RE.test(w)) tokens.add(w);
    for (const c of (hints && hints.companies) || []) for (const w of String(c).toLowerCase().split(/[^a-z0-9]+/)) if (w.length > 2 && !WEAK_TOKEN_RE.test(w)) tokens.add(w);
    const found = [];
    let signedIn = false, unrelated = 0;
    for (let u = 0; u < 4; u++) {
      for (const label of FEED_LABELS) {
        let res;
        try { res = await fetch(`https://mail.google.com/mail/u/${u}/feed/atom/${label}`, { credentials: 'include', cache: 'no-store' }); } catch (_) { continue; }
        if (!res.ok) { if (label === '') break; continue; }
        const xml = await res.text();
        if (!/<feed\b/i.test(xml)) { if (label === '') break; continue; }
        signedIn = true;
        for (const e of parseAtom(xml)) {
          if (e.issued && e.issued < cutoff) continue;
          const text = e.title + ' ' + e.summary;
          if (!VERIFY_WORDS_RE.test(text)) continue;
          const code = pickCode(text, hints && hints.len);
          if (!code) continue;
          const owner = codeOwner(e, tokens);
          if (!owner) { unrelated++; continue; }
          found.push({ code, issued: e.issued, tie: owner === 'employer', subject: e.title.slice(0, 140) });
        }
      }
    }
    if (!signedIn) return { ok: false, reason: 'gmail-not-signed-in' };
    if (unrelated) log(`${unrelated} code(s) in your Gmail not used: not from this employer`);
    if (!found.length) return { ok: false, reason: unrelated ? 'no-employer-code' : 'no-message' };
    // This employer's newest first. With no match by name, two different codes are a guess: neither is used.
    found.sort((a, b) => (b.tie - a.tie) || (b.issued - a.issued));
    if (!found[0].tie && found.some((f) => f.code !== found[0].code)) return { ok: false, reason: 'ambiguous' };
    log(`Verification code found in your signed-in Gmail${found[0].tie ? ' (sender matches the employer)' : ''}`);
    return { ok: true, code: found[0].code, link: null, subject: found[0].subject, source: 'gmail-session' };
  }

  /* ── messages ────────────────────────────────────────────────────────────── */

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string' || msg.type.indexOf('UA_MAIL_') !== 0) return;

    if (msg.type === 'UA_MAIL_CONNECT') {
      (async () => {
        if (msg.clientId) await local.set(K.CLIENT_ID, String(msg.clientId).trim());
        /* Say which thing is missing. With no oauth2 block in the manifest the
           Chrome-managed sign-in cannot work, so the only route is the PKCE
           flow, and that needs YOUR client ID. Without one the answer used to be
           "sign-in-failed" — which reads like Google refused you, not like a box
           was left empty. */
        if (!(await local.get(K.CLIENT_ID))) {
          const managed = await chromeToken(false).catch(() => null);
          if (!managed) return sendResponse({ ok: false, reason: 'no-client-id' });
        }
        const t = await getToken(true);
        if (!t) return sendResponse({ ok: false, reason: 'sign-in-failed' });
        let address = '';
        try { const me = await api('/profile', t); address = (me && me.emailAddress) || ''; } catch (_) {}
        await local.set(K.ACCOUNT, address);
        await local.set(K.ENABLED, true);
        log('Mailbox connected: ' + (address || 'unknown address') + ' (read-only)');
        sendResponse({ ok: true, address });
      })().catch(() => { try { sendResponse({ ok: false }); } catch (_) {} });
      return true;
    }

    if (msg.type === 'UA_MAIL_DISCONNECT') {
      (async () => {
        await dropToken();
        await local.set(K.ENABLED, false);
        await local.set(K.ACCOUNT, '');
        log('Mailbox disconnected and the token revoked');
        sendResponse({ ok: true });
      })().catch(() => { try { sendResponse({ ok: false }); } catch (_) {} });
      return true;
    }

    if (msg.type === 'UA_MAIL_STATUS') {
      (async () => {
        sendResponse({
          enabled: (await local.get(K.ENABLED)) === true,
          sessionFeed: (await local.get(K.SESSION_FEED)) === true,
          address: (await local.get(K.ACCOUNT)) || '',
          hasClientId: !!(await local.get(K.CLIENT_ID)),
          connected: !!(await sess.get(K.TOKEN)),
        });
      })().catch(() => { try { sendResponse({ ok: false }); } catch (_) {} });
      return true;
    }

    /* The only way to read anything. The caller must name the employer/ATS it is
       waiting on; there is no "list my mail" path. */
    if (msg.type === 'UA_MAIL_FIND_VERIFICATION') {
      (async () => {
        const apiOn = (await local.get(K.ENABLED)) === true;
        const feedOn = (await local.get(K.SESSION_FEED)) === true;
        if (!apiOn && !feedOn) return sendResponse({ ok: false, reason: 'disabled' });
        const hosts = Array.isArray(msg.hosts) ? msg.hosts.slice(0, 6) : [];
        // Fall back to the requesting tab's own host, never to "anything".
        if (!hosts.length && sender && sender.tab && sender.tab.url) {
          try { hosts.push(new URL(sender.tab.url).hostname); } catch (_) {}
        }
        if (!hosts.length) return sendResponse({ ok: false, reason: 'no-hosts' });
        const kind = msg.kind === 'reset' ? 'reset' : '';
        const hints = { hosts, companies: (msg.companies || []).slice(0, 3), since: Number(msg.since) || 0, kind, len: Math.min(12, Number(msg.len) || 0) };
        try {
          let r = apiOn ? await findVerification(hints) : { ok: false, reason: 'not-connected' };
          // The API route is not set up, or found nothing yet: try the signed-in Gmail
          // (codes only — the feed carries no links, so never for a reset).
          if (!r.ok && feedOn && !kind) r = await findViaGmailSession(hints);
          sendResponse(r);
        } catch (e) { sendResponse({ ok: false, reason: String(e.message || e) }); }
      })().catch(() => { try { sendResponse({ ok: false }); } catch (_) {} });
      return true;
    }
  });

  try { globalThis.__uaMailPickCode = pickCode; } catch (_) {}
  log('Mailbox module loaded (read-only, verification mail only)');
})();
