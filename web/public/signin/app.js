// Tier 3: sign in through Okta. Everything from the server is untrusted and is only ever
// set with textContent.
//
// Kept in this tab only (sessionStorage), because signing in leaves the page for Okta:
// - the session id and token, from POST /api/sessions with kind "okta";
// - one opaque handle per side, from POST /api/auth/start. The server activates it only
//   after Okta's callback checks out; the Okta token itself never reaches this page.
"use strict";

const STORE_KEY = "helpdesk-okta-v1";
const $ = (id) => document.getElementById(id);
const SIDES = { requester: "left", helpdesk: "right" };

const REASONS = {
  state: "That sign-in didn't match one this browser started. Try again.",
  expired: "That sign-in took too long or was already used. Try again.",
  okta_refused: "Okta didn't sign you in.",
  bad_code: "Okta's reply was malformed. Try again.",
  token_failed: "The site couldn't redeem Okta's code. Try again later.",
  token_invalid: "Okta's token didn't pass the site's checks, so it was refused.",
  wrong_person: "Okta signed in a different person from the one you picked, probably from an earlier sign-in in this browser. Refused. Try again.",
  not_helpdesk: "That person isn't in it-support, so they can't take the right side.",
  off: "Okta sign-in is switched off right now.",
};

let store = { session: null, sides: {}, pending: {} };
let siteKey = null;
let widgetId = null;
let turnstileToken = null;
let timer = null;

// 5b.1: the token exchange probe's record, by shape only (the grant itself is never kept).
// Every field is shown, false and 0 included: the probe exists to show what Okta did.
const PROBE_SKIP = new Set(["ts", "event", "side", "persona", "jti", "okta_status", "okta_error"]);
const probeParts = (rec) => [
  rec.okta_status !== undefined && `Okta HTTP ${rec.okta_status}`,
  rec.okta_error && `Okta error ${rec.okta_error}`,
  ...Object.entries(rec)
    .filter(([k]) => !PROBE_SKIP.has(k))
    .map(([k, v]) => `${k} ${v === null ? "none" : v}`),
];

const setText = (el, v) => { el.textContent = v == null ? "" : String(v); };

function save() {
  try { sessionStorage.setItem(STORE_KEY, JSON.stringify(store)); } catch (_) { /* private mode */ }
}

function load() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORE_KEY) || "null");
    if (saved && saved.session) store = { sides: {}, pending: {}, ...saved };
  } catch (_) { /* ignore */ }
}

async function call(method, path, body, side) {
  const headers = {
    "X-Helpdesk-Session": store.session.session,
    "X-Helpdesk-Token": store.session.token,
  };
  if (side && store.sides[side]) headers["X-Helpdesk-Identity"] = store.sides[side];
  const opts = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  let data = {};
  try { data = await res.json(); } catch (_) { /* empty */ }
  return { ok: res.ok, status: res.status, data };
}

// ---------------------------------------------------------------- after Okta's redirect

function readReturn() {
  const q = new URLSearchParams(location.search);
  const side = q.get("signed_in");
  const err = q.get("error");
  if (side && store.pending[side]) {
    store.sides[side] = store.pending[side];
    setText($("flash"), "Signed in through Okta.");
  } else if (err) {
    setText($("flash"), REASONS[err] || "The sign-in didn't complete.");
  }
  store.pending = {};
  save();
  if (side || err) history.replaceState(null, "", location.pathname);
}

// ---------------------------------------------------------------- start

function renderWidget() {
  if (!window.turnstile || !siteKey) return;
  widgetId = window.turnstile.render("#turnstile", {
    sitekey: siteKey,
    callback: (t) => { turnstileToken = t; $("start-btn").disabled = false; },
    "expired-callback": () => { turnstileToken = null; $("start-btn").disabled = true; },
    "error-callback": () => { turnstileToken = null; $("start-btn").disabled = true; },
  });
}

function loadTurnstile() {
  const script = document.createElement("script");
  script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  script.async = true;
  script.onload = renderWidget;
  document.head.appendChild(script);
}

async function startSession() {
  if (!turnstileToken) { setText($("start-status"), "Complete the human check first."); return; }
  $("start-btn").disabled = true;
  setText($("start-status"), "Starting…");
  const sent = turnstileToken;
  turnstileToken = null;
  let res;
  try {
    res = await fetch("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnstile: sent, kind: "okta" }),
    });
  } catch (_) {
    setText($("start-status"), "The site isn't reachable right now.");
    return;
  }
  let data = {};
  try { data = await res.json(); } catch (_) { /* empty */ }
  if (widgetId !== null && window.turnstile) window.turnstile.reset(widgetId);
  if (!res.ok) { setText($("start-status"), data.error || "Couldn't start a session."); return; }
  store = { session: { session: data.session, token: data.token }, sides: {}, pending: {} };
  save();
  setText($("start-status"), "");
  await open();
}

function sessionGone() {
  store = { session: null, sides: {}, pending: {} };
  try { sessionStorage.removeItem(STORE_KEY); } catch (_) { /* ignore */ }
  $("signin").hidden = true;
  $("start").hidden = false;
  setText($("start-status"), "This session has ended. Start a new one.");
  if (widgetId !== null && window.turnstile) window.turnstile.reset(widgetId);
  else if (siteKey) loadTurnstile();
}

// ---------------------------------------------------------------- the two sides

async function signIn(side, email) {
  const r = await call("POST", "/api/auth/start", { side, email });
  if (!r.ok) {
    if (r.status === 403) { sessionGone(); return; }
    setText($(`${SIDES[side]}-who`), r.data.error || "Couldn't start the sign-in.");
    return;
  }
  store.pending = { [side]: r.data.handle };
  save();
  location.assign(r.data.authorize_url);
}

function personaButtons(side, list) {
  const box = $(`${SIDES[side]}-personas`);
  box.replaceChildren();
  for (const p of list) {
    const btn = document.createElement("button");
    btn.type = "button";
    const how = p.method === "password" ? "password at Okta" : "no password, Demo IdP";
    btn.textContent = `Sign in as ${p.name} (${how})`;
    btn.addEventListener("click", () => signIn(side, p.email));
    box.appendChild(btn);
  }
}

async function showSide(side) {
  const who = $(`${SIDES[side]}-who`);
  if (!store.sides[side]) { setText(who, "Not signed in."); return null; }
  const r = await call("GET", "/api/auth/me", undefined, side);
  if (r.status === 403) { sessionGone(); return null; }
  if (!r.ok) {
    delete store.sides[side];
    save();
    setText(who, "Signed out: the Okta token expired or the server restarted. Sign in again.");
    return null;
  }
  const left = Math.max(0, r.data.expires_at - Math.floor(Date.now() / 1000));
  setText(
    who,
    `Signed in through Okta as ${r.data.name} <${r.data.email}>, role ${r.data.role}. ` +
      `Okta token id ${r.data.jti}, expires in ${Math.floor(left / 60)}m ${left % 60}s.`,
  );
  return r.data;
}

async function showLog() {
  const list = $("log");
  if (!store.sides.helpdesk) { list.replaceChildren(); return; }
  const r = await call("GET", "/api/log", undefined, "helpdesk");
  if (!r.ok) return;
  list.replaceChildren();
  for (const rec of r.data.sign_ins || []) {
    const li = document.createElement("li");
    const parts = [rec.ts, rec.event, rec.side, rec.persona, rec.method, rec.role, rec.reason,
      rec.event !== "okta_exchange_probe" && rec.okta_status && `Okta HTTP ${rec.okta_status}`,
      rec.event !== "okta_exchange_probe" && rec.okta_error && `Okta error ${rec.okta_error}`, rec.jti && `jti ${rec.jti}`,
      rec.id_token_idp && `idp ${rec.id_token_idp}`, rec.id_token_amr && `amr ${rec.id_token_amr.join(",")}`,
      ...(rec.event === "okta_exchange_probe" ? probeParts(rec) : [])];
    li.textContent = parts.filter(Boolean).join(" · ");
    list.appendChild(li);
  }
}

async function refresh() {
  await showSide("requester");
  await showSide("helpdesk");
  await showLog();
}

async function open() {
  const r = await call("GET", "/api/requesters");
  if (!r.ok) { sessionGone(); return; }
  $("start").hidden = true;
  $("signin").hidden = false;
  personaButtons("requester", r.data.requester || []);
  personaButtons("helpdesk", r.data.helpdesk || []);
  await refresh();
  clearInterval(timer);
  timer = setInterval(refresh, 5000);
}

// ---------------------------------------------------------------- boot

async function boot() {
  $("start-btn").addEventListener("click", startSession);
  let config = {};
  try { config = await (await fetch("/api/config")).json(); } catch (_) { /* offline */ }
  if (!config.tiers || !config.tiers.signIn) { $("off").hidden = false; return; }
  siteKey = config.turnstileSiteKey;
  load();
  readReturn();
  if (store.session) { await open(); return; }
  $("start").hidden = false;
  loadTurnstile();
}

boot();
