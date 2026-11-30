// Tier 3's Okta sign-in (src/okta-sign-in.ts, src/tier3.ts) against a fake Okta: keys are
// generated here at run time, and the token and JWKS endpoints are a fake fetch that checks
// what the site sends. Nothing here talks to Okta. Every refusal fails closed.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Directory } from "../src/directory.ts";
import { b64urlEncode, type KeyPair, signJws } from "../src/identity.ts";
import { JwksKeySet } from "../src/okta.ts";
import {
  ACCESS_TOKEN_TYPE,
  type OktaExchangeConfig,
  oktaExchangeConfig,
  TOKEN_EXCHANGE_GRANT,
} from "../src/okta-exchange.ts";
import {
  beginSignIn,
  type OktaSignInConfig,
  oktaPersonas,
  oktaSignInConfig,
  type PendingSignIn,
  sha256,
} from "../src/okta-sign-in.ts";
import { handleTier3Api, OktaSession, STATE_COOKIE, type Tier3Store } from "../src/tier3.ts";

// biome-ignore lint/suspicious/noExplicitAny: these tests read the API's fixed JSON replies.
type Json = any;

const NOW = 1_795_000_000;
const ISSUER = "https://savory-air-test.okta.com/oauth2/aus000000000test";
const SESSION_ID = "a".repeat(64);
const SESSION_TOKEN = "session-token-for-tests";
const ORIGIN = "http://127.0.0.1:8787";
const JAMIE = "jamie@example.test";
const CASEY = "casey.nguyen@example.test";
const MORGAN = "morgan.hale@example.test";
const SECRET = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));

const CONFIG: OktaSignInConfig = {
  issuer: ISSUER,
  audience: "api://savory-air-helpdesk",
  clientId: "0oasignin0000test",
  clientSecret: SECRET,
  redirectUri: "https://demo.example.test/auth/callback",
  demoIdpId: "0oademoidp000test",
  maxLifetimeSeconds: 300,
};

const ENV = {
  OKTA_ISSUER: CONFIG.issuer,
  OKTA_AUDIENCE: CONFIG.audience,
  OKTA_SIGN_IN_CLIENT_ID: CONFIG.clientId,
  OKTA_SIGN_IN_CLIENT_SECRET: CONFIG.clientSecret,
  OKTA_SIGN_IN_REDIRECT_URI: CONFIG.redirectUri,
  OKTA_DEMO_IDP_ID: CONFIG.demoIdpId,
};

class MemoryStore implements Tier3Store {
  pending = new Map<string, PendingSignIn>();
  log: Record<string, unknown>[] = [];
  async putPending(hash: string, p: PendingSignIn) {
    this.pending.set(hash, structuredClone(p));
  }
  async takePending(hash: string) {
    const p = this.pending.get(hash) ?? null;
    this.pending.delete(hash);
    return p;
  }
  async appendSignInLog(r: Record<string, unknown>) {
    this.log.push(r);
  }
  async readSignInLog() {
    return [...this.log];
  }
}

async function rsaKeys(): Promise<KeyPair> {
  return (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as KeyPair;
}

const KEYS = await rsaKeys();
const JWK = await (async () => {
  const { kty, n, e } = (await crypto.subtle.exportKey("jwk", KEYS.publicKey)) as Record<
    string,
    string
  >;
  return { kty, n, e, kid: "k1", alg: "RS256", use: "sig" };
})();

/**
 * A fake Okta. `issue` maps a code to the person and claims it signs in; the token
 * endpoint checks HTTP Basic, the redirect URI and the PKCE verifier against the
 * challenge it saw at /authorize (recorded by `authorize`).
 */
function fakeOkta() {
  const codes = new Map<string, { sub: string; challenge: string; claims?: object | undefined }>();
  const seen: { url: string; init?: RequestInit | undefined }[] = [];
  let tokenStatus = 200;
  const okta = {
    seen,
    setTokenStatus(s: number) {
      tokenStatus = s;
    },
    /** What Okta does at /authorize: remember the challenge against a new code. */
    authorize(url: string, sub: string, claims?: object): string {
      const q = new URL(url).searchParams;
      const code = b64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
      codes.set(code, { sub, challenge: q.get("code_challenge") ?? "", claims });
      return code;
    },
    fetch: (async (input: string, init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, init });
      if (url === `${ISSUER}/v1/keys`) return new Response(JSON.stringify({ keys: [JWK] }));
      if (url !== `${ISSUER}/v1/token`) return new Response("no", { status: 404 });
      const headers = new Headers(init?.headers);
      const expected = `Basic ${btoa(`${CONFIG.clientId}:${SECRET}`)}`;
      if (headers.get("authorization") !== expected) return new Response("{}", { status: 401 });
      const form = new URLSearchParams(String(init?.body));
      const entry = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      if (
        !entry ||
        form.get("grant_type") !== "authorization_code" ||
        form.get("redirect_uri") !== CONFIG.redirectUri ||
        form.has("client_secret") ||
        (await sha256(form.get("code_verifier") ?? "")) !== entry.challenge
      ) {
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      if (tokenStatus !== 200) return new Response("{}", { status: tokenStatus });
      const access = await signJws(
        { kid: "k1", typ: "JWT" },
        {
          iss: ISSUER,
          aud: CONFIG.audience,
          cid: CONFIG.clientId,
          sub: entry.sub,
          uid: "00u000000test",
          scp: ["openid"],
          jti: `AT.${b64urlEncode(crypto.getRandomValues(new Uint8Array(8)))}`,
          iat: NOW,
          exp: NOW + 300,
          ...entry.claims,
        },
        KEYS.privateKey,
        "RS256",
      );
      // An unsigned stand-in ID token: only its idp and amr are ever read.
      const idToken = `e30.${b64urlEncode(
        new TextEncoder().encode(
          JSON.stringify({ sub: entry.sub, idp: "0oademoidp000test", amr: ["fed"] }),
        ),
      )}.x`;
      return new Response(
        JSON.stringify({ access_token: access, id_token: idToken, token_type: "Bearer" }),
      );
    }) as unknown as typeof fetch,
  };
  return okta;
}

function setup(
  options: {
    exchange?: OktaExchangeConfig;
    /** Wraps the fake Okta's fetch, for the token exchange tests. */
    wrap?: (okta: ReturnType<typeof fakeOkta>) => typeof fetch;
  } = {},
) {
  const okta = fakeOkta();
  const store = new MemoryStore();
  const clock = { t: NOW };
  const session = new OktaSession({
    config: CONFIG,
    store,
    directory: Directory.load(),
    keys: new JwksKeySet({ issuer: ISSUER, fetch: okta.fetch, now: () => clock.t }),
    fetch: options.wrap ? options.wrap(okta) : okta.fetch,
    now: () => clock.t,
    ...(options.exchange ? { exchange: options.exchange } : {}),
  });
  const directory = Directory.load();
  const api = async (method: string, path: string, body?: unknown, identity?: string) => {
    const headers: Record<string, string> = {
      Host: "127.0.0.1:8787",
      "X-Helpdesk-Token": SESSION_TOKEN,
    };
    if (method === "POST") {
      headers.Origin = ORIGIN;
      headers["Content-Type"] = "application/json";
    }
    if (identity) headers["X-Helpdesk-Identity"] = identity;
    const res = await handleTier3Api(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers,
        body: body === undefined ? null : JSON.stringify(body),
      }),
      SESSION_ID,
      session,
      await sha256hex(SESSION_TOKEN),
      directory,
    );
    return { status: res.status, headers: res.headers, data: (await res.json()) as Json };
  };
  /** Start, let the fake Okta sign in `as`, and run the callback. */
  const signIn = async (side: string, email: string, as = email, claims?: object) => {
    const started = await api("POST", "/api/auth/start", { side, email });
    assert.equal(started.status, 200, JSON.stringify(started.data));
    const url = started.data.authorize_url as string;
    const state = new URL(url).searchParams.get("state") as string;
    const code = okta.authorize(url, as, claims);
    const result = await session.finish(state, code, null);
    return { started, url, state, code, result, handle: started.data.handle as string };
  };
  return { okta, store, clock, session, api, signIn };
}

async function sha256hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------- configuration

test("okta sign-in is off unless every piece of its configuration is set", () => {
  assert.ok(oktaSignInConfig(ENV));
  for (const name of Object.keys(ENV)) {
    assert.equal(oktaSignInConfig({ ...ENV, [name]: undefined }), null, name);
    assert.equal(oktaSignInConfig({ ...ENV, [name]: "" }), null, name);
  }
});

test("okta sign-in refuses a malformed issuer, redirect URI, client id or lifetime", () => {
  for (const bad of [
    { OKTA_ISSUER: "http://savory-air-test.okta.com/oauth2/aus000000000test" },
    { OKTA_ISSUER: "https://evil.example.test/oauth2/aus000000000test" },
    { OKTA_SIGN_IN_REDIRECT_URI: "http://demo.example.test/auth/callback" },
    { OKTA_SIGN_IN_REDIRECT_URI: "not a url" },
    { OKTA_SIGN_IN_CLIENT_ID: "0oa&x=1" },
    { OKTA_DEMO_IDP_ID: "../idp" },
    { OKTA_TOKEN_MAX_SECONDS: "0" },
    { OKTA_TOKEN_MAX_SECONDS: "lots" },
  ]) {
    assert.equal(oktaSignInConfig({ ...ENV, ...bad }), null, JSON.stringify(bad));
  }
  assert.ok(
    oktaSignInConfig({ ...ENV, OKTA_SIGN_IN_REDIRECT_URI: "http://127.0.0.1:8787/auth/callback" }),
  );
});

// ---------------------------------------------------------------- personas

test("okta personas: three people; the right side takes it-support only, admin only for Morgan", () => {
  const p = oktaPersonas(Directory.load());
  assert.deepEqual(
    p.requester.map((x) => x.email),
    [JAMIE, CASEY, MORGAN],
  );
  assert.deepEqual(
    p.helpdesk.map((x) => [x.email, x.role]),
    [
      [CASEY, "helpdesk"],
      [MORGAN, "admin"],
    ],
  );
});

// ---------------------------------------------------------------- the authorize URL

test("okta authorize URL: PKCE S256, the persona hinted, the demo IdP for Jamie and Casey only", async () => {
  for (const [email, viaIdp] of [
    [JAMIE, true],
    [CASEY, true],
    [MORGAN, false],
  ] as const) {
    const begun = await beginSignIn(CONFIG, SESSION_ID, "requester", email, NOW);
    const url = new URL(begun.url);
    assert.equal(`${url.origin}${url.pathname}`, `${ISSUER}/v1/authorize`);
    const q = url.searchParams;
    assert.equal(q.get("client_id"), CONFIG.clientId);
    assert.equal(q.get("redirect_uri"), CONFIG.redirectUri);
    assert.equal(q.get("response_type"), "code");
    assert.equal(q.get("code_challenge_method"), "S256");
    assert.equal(q.get("code_challenge"), await sha256(begun.pending.verifier));
    assert.equal(q.get("login_hint"), email);
    assert.equal(q.get("prompt"), "login");
    assert.equal(q.get("state"), begun.state);
    assert.ok(begun.state.startsWith(`${SESSION_ID}.`));
    assert.equal(q.get("idp"), viaIdp ? CONFIG.demoIdpId : null);
    assert.equal(begun.pending.method, viaIdp ? "demo-idp" : "password");
    // Nothing secret in the URL.
    assert.ok(!begun.url.includes(SECRET));
    assert.ok(!begun.url.includes(begun.pending.verifier));
    assert.ok(!begun.url.includes(begun.handle));
  }
});

// ---------------------------------------------------------------- the whole flow

test("okta sign-in: start sets an HttpOnly state cookie, the callback activates only that handle", async () => {
  const { api, signIn, okta, store } = setup();
  const s = await signIn("requester", JAMIE);
  const cookie = s.started.headers.get("Set-Cookie") ?? "";
  assert.match(cookie, new RegExp(`^${STATE_COOKIE}=${s.state.replace(".", "\\.")};`));
  for (const flag of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/", "Max-Age=600"]) {
    assert.ok(cookie.includes(flag), flag);
  }
  assert.deepEqual(s.result, { ok: true, side: "requester" });
  const me = await api("GET", "/api/auth/me", undefined, s.handle);
  assert.equal(me.status, 200);
  assert.equal(me.data.email, JAMIE);
  assert.equal(me.data.role, "requester");
  assert.equal(me.data.issuer, "okta");
  assert.match(me.data.jti, /^AT\./);
  assert.equal(me.data.expires_at, NOW + 300);
  // The token never reaches the page, the log or the response.
  const tokenCall = okta.seen.find((c) => c.url.endsWith("/v1/token"));
  assert.ok(tokenCall, "the code was redeemed at Okta's token endpoint");
  assert.equal(tokenCall.init?.redirect, "manual"); // workerd refuses "error"
  const body = JSON.stringify(me.data) + JSON.stringify(store.log);
  assert.ok(!body.includes("eyJ"), "no JWT in the reply or the log");
  const signedIn = store.log.find((r) => r.event === "okta_sign_in");
  assert.equal(signedIn?.id_token_idp, "0oademoidp000test");
  assert.deepEqual(signedIn?.id_token_amr, ["fed"]);
  assert.ok(!body.includes(SECRET));
  // A made-up handle identifies nobody.
  assert.equal((await api("GET", "/api/auth/me", undefined, "x".repeat(43))).status, 401);
});

test("okta sign-in: Morgan's password sign-in on the right is the admin; Casey is helpdesk", async () => {
  const { api, signIn } = setup();
  const morgan = await signIn("helpdesk", MORGAN);
  assert.equal((await api("GET", "/api/auth/me", undefined, morgan.handle)).data.role, "admin");
  const casey = await signIn("helpdesk", CASEY);
  assert.equal((await api("GET", "/api/auth/me", undefined, casey.handle)).data.role, "helpdesk");
  // The second sign-in on a side replaces the first.
  assert.equal((await api("GET", "/api/auth/me", undefined, morgan.handle)).status, 401);
});

test("okta sign-in: Jamie can't start on the right side, nor anyone outside the three", async () => {
  const { api } = setup();
  for (const [side, email] of [
    ["helpdesk", JAMIE],
    ["requester", "theo.park@example.test"],
    ["helpdesk", "theo.park@example.test"],
    ["requester", "hi@damiano.dev"],
    ["admin", MORGAN],
    ["requester", JAMIE.toUpperCase()],
  ]) {
    const r = await api("POST", "/api/auth/start", { side, email });
    assert.equal(r.status, 400, `${side} ${email}`);
    assert.equal(r.headers.get("Set-Cookie"), null);
  }
});

test("okta sign-in: a token for a different person than the one picked is refused", async () => {
  const { api, signIn, store } = setup();
  // Okta answered from an earlier session: Jamie picked, Casey came back.
  const s = await signIn("requester", JAMIE, CASEY);
  assert.deepEqual(s.result, { ok: false, reason: "wrong_person" });
  assert.equal((await api("GET", "/api/auth/me", undefined, s.handle)).status, 401);
  assert.equal(store.log.at(-1)?.event, "okta_sign_in_refused");
});

test("okta sign-in: Casey's token can't take the right side as Morgan", async () => {
  const { api, signIn } = setup();
  const s = await signIn("helpdesk", MORGAN, CASEY);
  assert.deepEqual(s.result, { ok: false, reason: "wrong_person" });
  assert.equal((await api("GET", "/api/auth/me", undefined, s.handle)).status, 401);
});

test("okta sign-in: a state is good once, and only for ten minutes", async () => {
  const { session, signIn, okta, clock, api } = setup();
  const s = await signIn("requester", JAMIE);
  assert.equal(s.result.ok, true);
  assert.deepEqual(await session.finish(s.state, s.code, null), { ok: false, reason: "expired" });

  const started = await api("POST", "/api/auth/start", { side: "requester", email: CASEY });
  const url = started.data.authorize_url as string;
  const state = new URL(url).searchParams.get("state") as string;
  clock.t += 601;
  const late = await session.finish(state, okta.authorize(url, CASEY), null);
  assert.deepEqual(late, { ok: false, reason: "expired" });

  assert.deepEqual(await session.finish(`${SESSION_ID}.${"b".repeat(43)}`, "code", null), {
    ok: false,
    reason: "expired",
  });
});

test("okta sign-in: Okta's error, a bad code, a failed redemption and a bad token are refused", async () => {
  const { session, api, okta, store } = setup();
  const start = async () => {
    const r = await api("POST", "/api/auth/start", { side: "requester", email: JAMIE });
    const url = r.data.authorize_url as string;
    return { url, state: new URL(url).searchParams.get("state") as string };
  };
  let s = await start();
  assert.deepEqual(await session.finish(s.state, null, "access_denied"), {
    ok: false,
    reason: "okta_refused",
  });
  s = await start();
  assert.deepEqual(await session.finish(s.state, "bad code!", null), {
    ok: false,
    reason: "bad_code",
  });
  s = await start();
  assert.deepEqual(await session.finish(s.state, "unknown-code", null), {
    ok: false,
    reason: "token_failed",
  });
  // Okta's status and OAuth error code reach the log, so a failed redemption can be diagnosed.
  assert.equal(store.log.at(-1)?.okta_status, 400);
  assert.equal(store.log.at(-1)?.okta_error, "invalid_grant");
  okta.setTokenStatus(500);
  s = await start();
  assert.deepEqual(await session.finish(s.state, okta.authorize(s.url, JAMIE), null), {
    ok: false,
    reason: "token_failed",
  });
  // A reply that isn't an OAuth error: the status alone.
  assert.equal(store.log.at(-1)?.okta_status, 500);
  assert.equal(store.log.at(-1)?.okta_error, undefined);
  okta.setTokenStatus(200);
  for (const claims of [
    { cid: "0oaanotherapp0test" },
    { aud: "api://default" },
    { iss: "https://savory-air-test.okta.com/oauth2/default" },
    { act: { sub: "0oaagent00000test" } },
    { exp: NOW - 60 },
    { exp: NOW + 3600 },
  ]) {
    s = await start();
    assert.deepEqual(
      await session.finish(s.state, okta.authorize(s.url, JAMIE, claims), null),
      { ok: false, reason: "token_invalid" },
      JSON.stringify(claims),
    );
  }
});

test("okta sign-in: the PKCE verifier from another sign-in doesn't redeem this code", async () => {
  const { session, api, okta } = setup();
  const a = await api("POST", "/api/auth/start", { side: "requester", email: JAMIE });
  const b = await api("POST", "/api/auth/start", { side: "requester", email: JAMIE });
  const stateB = new URL(b.data.authorize_url).searchParams.get("state") as string;
  // A code Okta issued against A's challenge, delivered with B's state.
  const code = okta.authorize(a.data.authorize_url, JAMIE);
  assert.deepEqual(await session.finish(stateB, code, null), { ok: false, reason: "token_failed" });
});

test("okta session API: the session token and origin are required; tickets wait for the next step", async () => {
  const { api, signIn } = setup();
  const s = await signIn("requester", JAMIE);
  const runs = await api("POST", "/api/runs", { ticket: "hi" }, s.handle);
  assert.equal(runs.status, 501);
  assert.equal((await api("GET", "/api/log", undefined, s.handle)).status, 403);
  const m = await signIn("helpdesk", MORGAN);
  const log = await api("GET", "/api/log", undefined, m.handle);
  assert.equal(log.status, 200);
  assert.deepEqual(
    log.data.sign_ins.map((r: Json) => r.event),
    ["okta_sign_in_started", "okta_sign_in", "okta_sign_in_started", "okta_sign_in"],
  );

  const session = new OktaSession({
    config: CONFIG,
    store: new MemoryStore(),
    directory: Directory.load(),
    keys: { key: async () => Promise.reject(new Error()) },
    fetch: fakeOkta().fetch,
  });
  const noToken = await handleTier3Api(
    new Request(`${ORIGIN}/api/requesters`, { headers: { Host: "127.0.0.1:8787" } }),
    SESSION_ID,
    session,
    await sha256hex(SESSION_TOKEN),
    Directory.load(),
  );
  assert.equal(noToken.status, 403);
  const crossOrigin = await handleTier3Api(
    new Request(`${ORIGIN}/api/auth/start`, {
      method: "POST",
      headers: {
        Host: "127.0.0.1:8787",
        Origin: "https://evil.example.test",
        "X-Helpdesk-Token": SESSION_TOKEN,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ side: "requester", email: JAMIE }),
    }),
    SESSION_ID,
    session,
    await sha256hex(SESSION_TOKEN),
    Directory.load(),
  );
  assert.equal(crossOrigin.status, 403);
});

test("okta sign-in expires with the Okta token", async () => {
  const { api, signIn, clock } = setup();
  const s = await signIn("requester", JAMIE);
  clock.t += 299;
  assert.equal((await api("GET", "/api/auth/me", undefined, s.handle)).status, 200);
  clock.t += 1;
  assert.equal((await api("GET", "/api/auth/me", undefined, s.handle)).status, 401);
});

// ---------------------------------------------------------------- 5b.1: the exchange probe

const AGENT_ID = "0oaagent00000test";
const AGENT_SECRET = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
const EXCHANGE: OktaExchangeConfig = {
  issuer: ISSUER,
  audience: CONFIG.audience,
  agentClientId: AGENT_ID,
  agentClientSecret: AGENT_SECRET,
};

/**
 * The fake Okta's token exchange in front of `fakeOkta`: checks the agent's HTTP Basic,
 * the grant type, the subject token type and the audience, then signs a grant with
 * `claims` (or answers `status` with an OAuth error). Records every exchange body.
 */
function withExchange(
  okta: ReturnType<typeof fakeOkta>,
  answer: { status?: number; error?: string; claims?: Record<string, unknown> } = {},
) {
  const bodies: URLSearchParams[] = [];
  const fetcher = (async (input: string, init?: RequestInit) => {
    const form = new URLSearchParams(String(init?.body ?? ""));
    if (String(input) !== `${ISSUER}/v1/token` || form.get("grant_type") !== TOKEN_EXCHANGE_GRANT) {
      return okta.fetch(input, init);
    }
    bodies.push(form);
    const auth = new Headers(init?.headers).get("authorization");
    if (auth !== `Basic ${btoa(`${AGENT_ID}:${AGENT_SECRET}`)}`) {
      return new Response(JSON.stringify({ error: "invalid_client" }), { status: 401 });
    }
    if (answer.status) {
      return new Response(
        JSON.stringify({ error: answer.error, error_description: "SECRET-TEXT" }),
        {
          status: answer.status,
        },
      );
    }
    const grant = await signJws(
      { kid: "k1", typ: "JWT" },
      {
        iss: ISSUER,
        aud: CONFIG.audience,
        cid: AGENT_ID,
        sub: JAMIE,
        scp: [form.get("scope")],
        act: { sub: AGENT_ID },
        jti: `AT.${b64urlEncode(crypto.getRandomValues(new Uint8Array(8)))}`,
        iat: NOW,
        exp: NOW + 300,
        ...answer.claims,
      },
      KEYS.privateKey,
      "RS256",
    );
    return new Response(JSON.stringify({ access_token: grant, token_type: "Bearer" }));
  }) as unknown as typeof fetch;
  return { fetcher, bodies };
}

test("exchange probe: off without the agent secret; the config checks every piece", () => {
  const env = {
    OKTA_ISSUER: ISSUER,
    OKTA_AUDIENCE: CONFIG.audience,
    OKTA_AGENT_CLIENT_ID: AGENT_ID,
  };
  assert.equal(oktaExchangeConfig(env), null);
  assert.deepEqual(oktaExchangeConfig({ ...env, OKTA_AGENT_CLIENT_SECRET: "s" }), {
    issuer: ISSUER,
    audience: CONFIG.audience,
    agentClientId: AGENT_ID,
    agentClientSecret: "s",
  });
  assert.equal(
    oktaExchangeConfig({
      ...env,
      OKTA_AGENT_CLIENT_SECRET: "s",
      OKTA_ISSUER: "https://evil.example.test/oauth2/x",
    }),
    null,
  );
  assert.equal(
    oktaExchangeConfig({ ...env, OKTA_AGENT_CLIENT_SECRET: "s", OKTA_AGENT_CLIENT_ID: "a b" }),
    null,
  );
});

test("exchange probe: no probe runs when the exchange is off", async () => {
  const { signIn, store } = setup();
  assert.equal((await signIn("requester", JAMIE)).result.ok, true);
  assert.equal(store.log.filter((r) => r.event === "okta_exchange_probe").length, 0);
});

/** A session with the exchange on, whose fake Okta answers exchanges with `answer`. */
function exchangeSetup(answer: Parameters<typeof withExchange>[1] = {}) {
  let bodies: URLSearchParams[] = [];
  const t = setup({
    exchange: EXCHANGE,
    wrap: (okta) => {
      const ex = withExchange(okta, answer);
      bodies = ex.bodies;
      return ex.fetcher;
    },
  });
  return { ...t, bodies: () => bodies };
}

const probes = (log: Record<string, unknown>[]) =>
  log.filter((r) => r.event === "okta_exchange_probe");

test("exchange probe: after a sign-in, one exchange as the agent, logged by shape only", async () => {
  const { signIn, store, bodies } = exchangeSetup();
  const { result } = await signIn("requester", JAMIE);
  assert.deepEqual(result, { ok: true, side: "requester" });
  // One exchange: the person's access token as subject, one scope, the API audience.
  assert.equal(bodies().length, 1);
  const form = bodies()[0] as URLSearchParams;
  assert.equal(form.get("subject_token_type"), ACCESS_TOKEN_TYPE);
  assert.equal(form.get("scope"), "runbooks:read");
  assert.equal(form.get("audience"), CONFIG.audience);
  assert.match(form.get("subject_token") ?? "", /^eyJ/);
  assert.equal(form.has("client_secret"), false, "the agent authenticates over HTTP Basic");
  const [probe] = probes(store.log);
  assert.ok(probe);
  assert.equal(probe.result, "granted");
  assert.equal(probe.signature, "ok");
  assert.equal(probe.claims, "act,aud,cid,exp,iat,iss,jti,scp,sub");
  assert.equal(probe.cid, AGENT_ID);
  assert.equal(probe.cid_is_agent, true);
  assert.equal(probe.scp, "runbooks:read");
  assert.equal(probe.act_sub, AGENT_ID);
  assert.equal(probe.lifetime_seconds, 300);
  assert.equal(probe.verifier, "ok");
  assert.equal(probe.persona, JAMIE);
  // Neither token reaches the log.
  assert.ok(!JSON.stringify(store.log).includes("eyJ"), "no JWT in the log");
});

test("exchange probe: a grant without act is reported, and the verifier refuses it", async () => {
  const { signIn, store } = exchangeSetup({ claims: { act: undefined } });
  assert.equal((await signIn("requester", JAMIE)).result.ok, true);
  const [probe] = probes(store.log);
  assert.equal(probe?.act_sub, null);
  assert.equal(probe?.verifier, "missing claim act");
});

test("exchange probe: Okta's refusal is logged by status and error code only", async () => {
  const { signIn, store } = exchangeSetup({ status: 400, error: "invalid_scope" });
  assert.equal((await signIn("requester", JAMIE)).result.ok, true, "the sign-in still succeeds");
  const [probe] = probes(store.log);
  assert.equal(probe?.result, "refused");
  assert.equal(probe?.okta_status, 400);
  assert.equal(probe?.okta_error, "invalid_scope");
  assert.ok(!JSON.stringify(store.log).includes("SECRET-TEXT"), "Okta's description is never kept");
});

test("exchange probe: a wrong agent secret shows as invalid_client", async () => {
  const { signIn, store } = setup({
    exchange: { ...EXCHANGE, agentClientSecret: "wrong" },
    wrap: (okta) => withExchange(okta).fetcher,
  });
  assert.equal((await signIn("requester", JAMIE)).result.ok, true);
  const [probe] = probes(store.log);
  assert.equal(probe?.okta_status, 401);
  assert.equal(probe?.okta_error, "invalid_client");
});

test("exchange probe: a grant from the wrong client or with two scopes is reported", async () => {
  let t = exchangeSetup({ claims: { cid: "0oasomeoneelse000" } });
  await t.signIn("requester", JAMIE);
  let [probe] = probes(t.store.log);
  assert.equal(probe?.cid_is_agent, false);
  assert.equal(probe?.verifier, "not issued to the agent");
  t = exchangeSetup({ claims: { scp: ["runbooks:read", "directory:read"] } });
  await t.signIn("requester", JAMIE);
  [probe] = probes(t.store.log);
  assert.equal(probe?.scp, "runbooks:read directory:read");
  assert.equal(probe?.verifier, "wrong scope");
});

test("exchange probe: a fetch that throws is reported by name, not as a bare refusal", async () => {
  const { signIn, store } = setup({
    exchange: EXCHANGE,
    wrap: (okta) =>
      (async (input: string, init?: RequestInit) => {
        const form = new URLSearchParams(String(init?.body ?? ""));
        if (form.get("grant_type") === TOKEN_EXCHANGE_GRANT) throw new TypeError("refused");
        return okta.fetch(input, init);
      }) as unknown as typeof fetch,
  });
  assert.equal((await signIn("requester", JAMIE)).result.ok, true);
  const [probe] = probes(store.log);
  assert.equal(probe?.result, "refused");
  assert.equal(probe?.problem, "fetch_failed");
  assert.equal(probe?.error_name, "TypeError");
});
