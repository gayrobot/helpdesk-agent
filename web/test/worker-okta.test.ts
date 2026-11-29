// Tier 3's routes in workerd (test/worker/wrangler.okta.jsonc): Okta sessions, a whole
// sign-in through the callback, and the callback's cookie check. Okta is faked inside the
// isolate (test/worker/entry-okta.ts); nothing here reaches Okta. The token checks are
// covered in detail in okta-sign-in.test.ts.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { b64urlEncode } from "../src/identity.ts";
import { HOST, startLocalWorker } from "../src/node/dev-worker.ts";

// biome-ignore lint/suspicious/noExplicitAny: these tests read the API's fixed JSON replies.
type Json = any;

const CONFIG = new URL("./worker/wrangler.okta.jsonc", import.meta.url).pathname;
const state = mkdtempSync(join(tmpdir(), "helpdesk-okta-"));
let worker: Awaited<ReturnType<typeof startLocalWorker>>;
let origin = "";

before(async () => {
  process.env.OKTA_SIGN_IN_CLIENT_SECRET = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  worker = await startLocalWorker(0, CONFIG, state);
  origin = `http://${HOST}:${(await worker.url).port}`;
});

after(async () => {
  delete process.env.OKTA_SIGN_IN_CLIENT_SECRET;
  await worker?.dispose();
  rmSync(state, { recursive: true, force: true });
});

async function newSession(kind?: string) {
  const res = await fetch(`${origin}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ turnstile: "test-human", ...(kind ? { kind } : {}) }),
  });
  return { status: res.status, data: (await res.json()) as Record<string, string> };
}

function caller(id: string, token: string) {
  return async (method: string, path: string, body?: unknown) => {
    const headers: Record<string, string> = {
      "X-Helpdesk-Session": id,
      "X-Helpdesk-Token": token,
      Origin: origin,
    };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const r = await fetch(`${origin}${path}`, init);
    return { status: r.status, headers: r.headers, data: (await r.json()) as Json };
  };
}

const callback = (query: Record<string, string>, cookie?: string) =>
  fetch(`${origin}/auth/callback?${new URLSearchParams(query)}`, {
    redirect: "manual",
    headers: cookie ? { Cookie: cookie } : {},
  });

test("okta worker: the config says sign-in is on, and the page is served", async () => {
  const config = (await (await fetch(`${origin}/api/config`)).json()) as Json;
  assert.equal(config.tiers.signIn, true);
  const page = await fetch(`${origin}/signin/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Sign in with Okta/);
});

test("okta worker: an Okta session offers the three personas and starts a sign-in", async () => {
  const s = await newSession("okta");
  assert.equal(s.status, 201);
  const call = caller(s.data.session as string, s.data.token as string);
  const personas = await call("GET", "/api/requesters");
  assert.equal(personas.status, 200);
  assert.equal(personas.data.issuer, "okta");
  assert.equal(personas.data.requester.length, 3);
  const started = await call("POST", "/api/auth/start", {
    side: "requester",
    email: "jamie@example.test",
  });
  assert.equal(started.status, 200);
  const url = new URL(started.data.authorize_url);
  assert.equal(url.origin, "https://savory-air-test.okta.com");
  assert.equal(url.searchParams.get("idp"), "0oademoidp000test");
  const cookie = started.headers.get("Set-Cookie") ?? "";
  assert.match(cookie, /^__Host-helpdesk-okta-state=[0-9a-f]{64}\.[A-Za-z0-9_-]{43};/);
  assert.match(cookie, /HttpOnly/);
  // Before the callback, the handle identifies nobody; tickets aren't offered yet.
  const me = await fetch(`${origin}/api/auth/me`, {
    headers: {
      "X-Helpdesk-Session": s.data.session as string,
      "X-Helpdesk-Token": s.data.token as string,
      "X-Helpdesk-Identity": started.data.handle,
    },
  });
  assert.equal(me.status, 401);
});

test("okta worker: the callback needs this browser's cookie to match the state", async () => {
  const s = await newSession("okta");
  const call = caller(s.data.session as string, s.data.token as string);
  const started = await call("POST", "/api/auth/start", {
    side: "helpdesk",
    email: "morgan.hale@example.test",
  });
  const stateValue = new URL(started.data.authorize_url).searchParams.get("state") as string;
  const cookie = `__Host-helpdesk-okta-state=${stateValue}`;
  const location = (r: Response) => r.headers.get("Location");

  // No cookie, or another state's cookie: refused before the session is asked.
  let r = await callback({ state: stateValue, code: "abc" });
  assert.equal(r.status, 303);
  assert.equal(location(r), "/signin/?error=state");
  r = await callback(
    { state: stateValue, code: "abc" },
    `__Host-helpdesk-okta-state=${"0".repeat(64)}.${"x".repeat(43)}`,
  );
  assert.equal(location(r), "/signin/?error=state");
  r = await callback(
    { state: "not-a-state", code: "abc" },
    "__Host-helpdesk-okta-state=not-a-state",
  );
  assert.equal(location(r), "/signin/?error=state");

  // Okta's own refusal, with the right cookie: the pending sign-in is used up.
  r = await callback(
    { state: stateValue, error: "access_denied", error_description: "<b>x</b>" },
    cookie,
  );
  assert.equal(r.status, 303);
  assert.equal(location(r), "/signin/?error=okta_refused");
  assert.match(r.headers.get("Set-Cookie") ?? "", /Max-Age=0/);
  r = await callback({ state: stateValue, code: "abc" }, cookie);
  assert.equal(location(r), "/signin/?error=expired");
});

test("okta worker: a dev session has no Okta routes, and the kind is checked", async () => {
  const dev = await newSession();
  assert.equal(dev.status, 201);
  const call = caller(dev.data.session as string, dev.data.token as string);
  const started = await call("POST", "/api/auth/start", {
    side: "requester",
    email: "jamie@example.test",
  });
  assert.notEqual(started.status, 200);
  assert.equal(started.headers.get("Set-Cookie"), null);
  assert.equal((await newSession("Okta")).status, 400);
  assert.equal((await newSession("none")).status, 400);
});

/** Start a sign-in and come back from the fake Okta as `as`. */
async function oktaSignIn(
  call: ReturnType<typeof caller>,
  side: string,
  email: string,
  as = email,
) {
  const started = await call("POST", "/api/auth/start", { side, email });
  assert.equal(started.status, 200);
  const stateValue = new URL(started.data.authorize_url).searchParams.get("state") as string;
  const code = b64urlEncode(new TextEncoder().encode(as));
  const r = await callback({ state: stateValue, code }, `__Host-helpdesk-okta-state=${stateValue}`);
  assert.equal(r.status, 303);
  return { handle: started.data.handle as string, location: r.headers.get("Location") };
}

test("okta worker: a whole sign-in, then Morgan as admin, and the wrong person refused", async () => {
  const s = await newSession("okta");
  const id = s.data.session as string;
  const token = s.data.token as string;
  const call = caller(id, token);
  const me = async (handle: string) => {
    const r = await fetch(`${origin}/api/auth/me`, {
      headers: {
        "X-Helpdesk-Session": id,
        "X-Helpdesk-Token": token,
        "X-Helpdesk-Identity": handle,
      },
    });
    return { status: r.status, data: (await r.json()) as Json };
  };

  const jamie = await oktaSignIn(call, "requester", "jamie@example.test");
  assert.equal(jamie.location, "/signin/?signed_in=requester");
  const who = await me(jamie.handle);
  assert.equal(who.status, 200);
  assert.equal(who.data.email, "jamie@example.test");
  assert.equal(who.data.issuer, "okta");
  assert.equal(who.data.role, "requester");

  const morgan = await oktaSignIn(call, "helpdesk", "morgan.hale@example.test");
  assert.equal(morgan.location, "/signin/?signed_in=helpdesk");
  assert.equal((await me(morgan.handle)).data.role, "admin");

  const wrong = await oktaSignIn(
    call,
    "requester",
    "casey.nguyen@example.test",
    "jamie@example.test",
  );
  assert.equal(wrong.location, "/signin/?error=wrong_person");
  assert.equal((await me(wrong.handle)).status, 401);
});

test("okta worker: an Okta session never takes a simulated sign-in", async () => {
  const s = await newSession("okta");
  const call = caller(s.data.session as string, s.data.token as string);
  const r = await call("POST", "/api/sign-in", { side: "requester", email: "jamie@example.test" });
  assert.notEqual(r.status, 200);
  assert.equal(r.data.token, undefined);
});
