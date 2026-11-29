// The Savory Air Demo IdP (src/demo-idp.ts), with keys generated at test time and a fake
// Turnstile. Nothing here talks to Okta.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  type CodeRecord,
  DEMO_IDP_PATH,
  type DemoIdpConfig,
  type DemoIdpDeps,
  DemoIdpState,
  generateSigningJwk,
  handleDemoIdp,
  type KeyValue,
  loadSigningKey,
  PERSONAS,
} from "../src/demo-idp.ts";
import { b64urlEncode, type Key, parseClaims, verifyJwsSignature } from "../src/identity.ts";

const ORIGIN = "https://demo.example.test";
const ISSUER = `${ORIGIN}${DEMO_IDP_PATH}`;
const REDIRECT = "https://org.example.test/oauth2/v1/authorize/callback";
const CLIENT_ID = "okta-savory-air";
const SECRET = "test-client-secret-generated-for-this-test";
const VERIFIER = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
const JAMIE = "jamie@example.test";

const challengeOf = async (v: string) =>
  b64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v))));

class MapKV implements KeyValue {
  readonly map = new Map<string, unknown>();
  async get<T>(key: string) {
    return structuredClone(this.map.get(key)) as T | undefined;
  }
  async put<T>(key: string, value: T) {
    this.map.set(key, structuredClone(value));
  }
  async delete(key: string) {
    return this.map.delete(key);
  }
  async list<T>({ prefix }: { prefix: string }) {
    return new Map([...this.map].filter(([k]) => k.startsWith(prefix))) as Map<string, T>;
  }
}

const jwk = await generateSigningJwk();
const signingKey = await loadSigningKey(JSON.stringify(jwk));
const publicKey = await crypto.subtle.importKey(
  "jwk",
  signingKey.publicJwk,
  { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
  false,
  ["verify"],
);

const config: DemoIdpConfig = {
  issuer: ISSUER,
  clientId: CLIENT_ID,
  clientSecret: SECRET,
  redirectUri: REDIRECT,
  signingKey,
  turnstileSiteKey: "1x00000000000000000000AA",
};

function harness(opts: { turnstile?: boolean; allow?: boolean; clock?: { t: number } } = {}) {
  const clock = opts.clock ?? { t: 1_800_000_000 };
  const state = new DemoIdpState(new MapKV());
  const deps: DemoIdpDeps = {
    config,
    issueCode: (h, r) => state.issueCode(h, r, clock.t),
    takeCode: (h) => state.takeCode(h, clock.t),
    allowSignIn: async () => opts.allow ?? true,
    verifyTurnstile: async (t) => (opts.turnstile ?? true) && t === "ok",
    now: () => clock.t,
  };
  return { deps, clock, call: (r: Request) => handleDemoIdp(r, deps) };
}

async function authorizeParams(extra: Record<string, string> = {}) {
  return new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    response_type: "code",
    scope: "openid email profile",
    state: "okta-state-123",
    nonce: "okta-nonce-456",
    code_challenge: await challengeOf(VERIFIER),
    code_challenge_method: "S256",
    ...extra,
  });
}

const getAuthorize = (params: URLSearchParams) =>
  new Request(`${ISSUER}/authorize?${params}`, { method: "GET" });

function postPicker(params: URLSearchParams, persona: string, opts: { origin?: string } = {}) {
  const form = new URLSearchParams(params);
  form.set("persona", persona);
  form.set("cf-turnstile-response", "ok");
  return new Request(`${ISSUER}/authorize`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: opts.origin ?? ORIGIN,
    },
    body: form.toString(),
  });
}

function tokenRequest(fields: Record<string, string>, basic: boolean | string = true) {
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
  const body = new URLSearchParams(fields);
  if (basic === true) headers.Authorization = `Basic ${btoa(`${CLIENT_ID}:${SECRET}`)}`;
  else if (typeof basic === "string") headers.Authorization = basic;
  return new Request(`${ISSUER}/token`, { method: "POST", headers, body: body.toString() });
}

async function signInCode(h: ReturnType<typeof harness>, persona = JAMIE) {
  const res = await h.call(postPicker(await authorizeParams(), persona));
  assert.equal(res.status, 303);
  const location = new URL(res.headers.get("Location") ?? "");
  return { code: location.searchParams.get("code") ?? "", location };
}

const redeem = (code: string, extra: Record<string, string> = {}, basic: boolean | string = true) =>
  tokenRequest(
    {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
      ...extra,
    },
    basic,
  );

// ---------------------------------------------------------------- keys and discovery

test("demo_idp_keys_serve_the_public_half_only", async () => {
  const res = await harness().call(new Request(`${ISSUER}/keys`));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { keys: Record<string, unknown>[] };
  assert.equal(body.keys.length, 1);
  const key = body.keys[0] as Record<string, unknown>;
  assert.deepEqual(Object.keys(key).sort(), ["alg", "e", "kid", "kty", "n", "use"]);
  assert.equal(key.alg, "RS256");
  for (const priv of ["d", "p", "q", "dp", "dq", "qi"]) assert.equal(priv in key, false);
});

test("demo_idp_kid_is_the_rfc7638_thumbprint_and_stable", async () => {
  const again = await loadSigningKey(JSON.stringify(jwk));
  assert.equal(again.kid, signingKey.kid);
  const other = await loadSigningKey(JSON.stringify(await generateSigningJwk()));
  assert.notEqual(other.kid, signingKey.kid);
});

test("demo_idp_refuses_a_bad_signing_key_without_echoing_it", async () => {
  const pub = { kty: "RSA", n: jwk.n, e: jwk.e };
  for (const bad of ["not json", JSON.stringify(pub), JSON.stringify({ kty: "EC" })]) {
    await assert.rejects(loadSigningKey(bad), (e: Error) => !e.message.includes(String(jwk.n)));
  }
  const small = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 1024,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const smallJwk = await crypto.subtle.exportKey(
    "jwk",
    (small as unknown as { privateKey: Key }).privateKey,
  );
  await assert.rejects(loadSigningKey(JSON.stringify(smallJwk)), /too small/);
});

test("demo_idp_discovery_names_this_issuer", async () => {
  const res = await harness().call(new Request(`${ISSUER}/.well-known/openid-configuration`));
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.issuer, ISSUER);
  assert.equal(body.token_endpoint, `${ISSUER}/token`);
  assert.equal(body.jwks_uri, `${ISSUER}/keys`);
  assert.deepEqual(body.code_challenge_methods_supported, ["S256"]);
});

// ---------------------------------------------------------------- authorize

test("demo_idp_authorize_ignores_a_forwarded_prompt_or_max_age", async () => {
  // Tier 3 asks Okta for prompt=login; if Okta forwards it, the picker still shows.
  const params = await authorizeParams({ login_hint: JAMIE, prompt: "login", max_age: "0" });
  const res = await harness().call(getAuthorize(params));
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Continue as Jamie Rivera/);
});

test("demo_idp_authorize_shows_the_picker_with_turnstile", async () => {
  const res = await harness().call(getAuthorize(await authorizeParams({ login_hint: JAMIE })));
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /Continue as Jamie Rivera/);
  assert.match(html, /Continue as Casey Nguyen/);
  assert.match(html, /class="cf-turnstile"/);
  assert.doesNotMatch(html, /value="morgan/i, "no button for Morgan");
  const csp = res.headers.get("Content-Security-Policy") ?? "";
  assert.match(csp, /form-action 'self' https:\/\/org\.example\.test;/);
  assert.match(csp, /frame-ancestors 'none'/);
  // Under no-referrer, a browser's form POST sends `Origin: null` and the picker's own
  // same-origin check would refuse every visitor (seen in a real browser).
  assert.equal(res.headers.get("Referrer-Policy"), "same-origin");
});

test("demo_idp_authorize_escapes_what_it_carries", async () => {
  const res = await harness().call(
    getAuthorize(await authorizeParams({ state: '"><script>alert(1)</script>' })),
  );
  const html = await res.text();
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&quot;&gt;&lt;script&gt;/);
});

const badAuthorize: [string, Record<string, string>][] = [
  ["an unknown client", { client_id: "someone-else" }],
  ["another redirect URI", { redirect_uri: "https://evil.example.test/callback" }],
  ["the implicit flow", { response_type: "id_token" }],
  ["no PKCE", { code_challenge_method: "" }],
  ["plain PKCE", { code_challenge_method: "plain" }],
  ["a short challenge", { code_challenge: "abc" }],
  ["no openid scope", { scope: "email" }],
  ["an extra scope", { scope: "openid okta.users.manage" }],
  ["no state", { state: "" }],
  ["form_post", { response_mode: "form_post" }],
];

for (const [name, extra] of badAuthorize) {
  test(`demo_idp_authorize_refuses[${name}]`, async () => {
    const res = await harness().call(getAuthorize(await authorizeParams(extra)));
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("Location"), null, "never redirects an unchecked request");
  });
}

test("demo_idp_authorize_refuses_a_repeated_parameter", async () => {
  const params = await authorizeParams();
  params.append("redirect_uri", "https://evil.example.test/callback");
  assert.equal((await harness().call(getAuthorize(params))).status, 400);
});

// ---------------------------------------------------------------- signed request objects

async function requestObject(claims: Record<string, unknown>, secret = SECRET, alg = "HS256") {
  const enc = (o: unknown) => b64urlEncode(new TextEncoder().encode(JSON.stringify(o)));
  const head = `${enc({ alg, typ: "JWT" })}.${enc(claims)}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(head)));
  return `${head}.${b64urlEncode(sig)}`;
}

async function signedParams(
  claimsExtra: Record<string, unknown> = {},
  secret = SECRET,
  alg = "HS256",
) {
  const claims = Object.fromEntries(await authorizeParams());
  const jwt = await requestObject(
    { ...claims, iss: CLIENT_ID, aud: ISSUER, ...claimsExtra },
    secret,
    alg,
  );
  return new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: "code",
    scope: "openid email profile",
    request: jwt,
  });
}

test("demo_idp_authorize_accepts_okta_signed_request_object", async () => {
  const res = await harness().call(getAuthorize(await signedParams()));
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /name="redirect_uri" value="https:\/\/org\.example\.test/);
  assert.match(html, /name="state" value="okta-state-123"/);
  assert.doesNotMatch(html, /name="request"/);
});

const badRequestObjects: [string, () => Promise<URLSearchParams>][] = [
  ["a wrong secret", () => signedParams({}, "not-the-secret")],
  ["alg none", () => signedParams({}, SECRET, "none")],
  ["another issuer", () => signedParams({ iss: "someone" })],
  ["another audience", () => signedParams({ aud: "https://evil.example.test" })],
  ["expired", () => signedParams({ exp: 1_000 })],
  [
    "a redirect URI that differs from the URL's",
    async () => {
      const p = await signedParams({ redirect_uri: "https://evil.example.test/cb" });
      p.set("redirect_uri", REDIRECT);
      return p;
    },
  ],
  [
    "a redirect URI inside that isn't Okta's",
    () => signedParams({ redirect_uri: "https://evil.example.test/cb" }),
  ],
];

for (const [name, make] of badRequestObjects) {
  test(`demo_idp_authorize_refuses_request_object[${name}]`, async () => {
    const res = await harness().call(getAuthorize(await make()));
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("Location"), null);
  });
}

test("demo_idp_authorize_refuses_request_uri", async () => {
  const p = await authorizeParams({ request_uri: "https://evil.example.test/r" });
  assert.equal((await harness().call(getAuthorize(p))).status, 400);
});

// ---------------------------------------------------------------- the picker's form

test("demo_idp_picker_vouches_only_for_the_two_personas", async () => {
  const params = await authorizeParams();
  for (const who of [
    "morgan.hale@example.test",
    "hi@damiano.dev",
    "sam.whitfield@example.test",
    "JAMIE@example.test",
    "constructor",
    "__proto__",
    "",
  ]) {
    const res = await harness().call(postPicker(params, who));
    assert.equal(res.status, 400, who);
    assert.equal(res.headers.get("Location"), null, who);
  }
  assert.deepEqual(Object.keys(PERSONAS).sort(), ["casey.nguyen@example.test", JAMIE]);
});

test("demo_idp_picker_refuses_another_origin", async () => {
  const res = await harness().call(
    postPicker(await authorizeParams(), JAMIE, { origin: "https://evil.example.test" }),
  );
  assert.equal(res.status, 403);
});

test("demo_idp_picker_needs_turnstile", async () => {
  const res = await harness({ turnstile: false }).call(postPicker(await authorizeParams(), JAMIE));
  assert.equal(res.status, 200);
  assert.match(await res.text(), /bot check didn&#39;t pass/);
});

test("demo_idp_picker_respects_the_limit", async () => {
  const res = await harness({ allow: false }).call(postPicker(await authorizeParams(), JAMIE));
  assert.equal(res.status, 429);
});

test("demo_idp_picker_rechecks_the_oauth_parameters", async () => {
  const params = await authorizeParams({ redirect_uri: "https://evil.example.test/callback" });
  const res = await harness().call(postPicker(params, JAMIE));
  assert.equal(res.status, 400);
  assert.equal(res.headers.get("Location"), null);
});

test("demo_idp_picker_sends_a_code_and_the_state_to_okta", async () => {
  const { location } = await signInCode(harness());
  assert.equal(`${location.origin}${location.pathname}`, REDIRECT);
  assert.equal(location.searchParams.get("state"), "okta-state-123");
  assert.match(location.searchParams.get("code") ?? "", /^[A-Za-z0-9_-]{43}$/);
});

// ---------------------------------------------------------------- token

test("demo_idp_token_signs_an_id_token_with_the_login_in_email", async () => {
  const h = harness();
  const { code } = await signInCode(h, "casey.nguyen@example.test");
  const res = await h.call(redeem(code));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.token_type, "Bearer");
  assert.equal(typeof body.access_token, "string");
  const { header, payload } = await verifyJwsSignature(String(body.id_token), publicKey, "RS256");
  assert.equal(header.kid, signingKey.kid);
  const claims = parseClaims(payload);
  assert.equal(claims.iss, ISSUER);
  assert.equal(claims.aud, CLIENT_ID);
  assert.equal(claims.sub, "casey.nguyen@example.test");
  assert.equal(claims.email, "casey.nguyen@example.test");
  assert.equal(claims.email_verified, true);
  assert.equal(claims.nonce, "okta-nonce-456");
  assert.equal(claims.name, "Casey Nguyen");
  assert.equal(Number(claims.exp) - Number(claims.iat), 300);
});

test("demo_idp_token_accepts_client_secret_post", async () => {
  const h = harness();
  const { code } = await signInCode(h);
  const res = await h.call(redeem(code, { client_id: CLIENT_ID, client_secret: SECRET }, false));
  assert.equal(res.status, 200);
});

test("demo_idp_token_refuses_two_client_auth_methods", async () => {
  const h = harness();
  const { code } = await signInCode(h);
  const res = await h.call(redeem(code, { client_id: CLIENT_ID, client_secret: SECRET }));
  assert.equal(res.status, 400);
});

const badClients: [string, Record<string, string>, boolean | string][] = [
  ["no credentials", {}, false],
  ["a wrong secret (Basic)", {}, `Basic ${btoa(`${CLIENT_ID}:wrong`)}`],
  ["a wrong secret (post)", { client_id: CLIENT_ID, client_secret: "wrong" }, false],
  ["another client", {}, `Basic ${btoa(`someone:${SECRET}`)}`],
  ["a body id that differs from Basic", { client_id: "someone" }, true],
  ["a malformed header", {}, "Bearer abc"],
];

for (const [name, extra, basic] of badClients) {
  test(`demo_idp_token_refuses_the_client[${name}]`, async () => {
    const h = harness();
    const { code } = await signInCode(h);
    const res = await h.call(redeem(code, extra, basic));
    assert.equal(res.status, 401);
    assert.equal(((await res.json()) as { error: string }).error, "invalid_client");
  });
}

test("demo_idp_token_codes_are_single_use", async () => {
  const h = harness();
  const { code } = await signInCode(h);
  assert.equal((await h.call(redeem(code))).status, 200);
  const again = await h.call(redeem(code));
  assert.equal(again.status, 400);
  assert.equal(((await again.json()) as { error: string }).error, "invalid_grant");
});

test("demo_idp_token_a_wrong_verifier_spends_the_code", async () => {
  const h = harness();
  const { code } = await signInCode(h);
  const wrong = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  assert.equal((await h.call(redeem(code, { code_verifier: wrong }))).status, 400);
  assert.equal((await h.call(redeem(code))).status, 400, "spent by the first try");
});

test("demo_idp_token_refuses_another_redirect_uri", async () => {
  const h = harness();
  const { code } = await signInCode(h);
  const res = await h.call(redeem(code, { redirect_uri: "https://evil.example.test/cb" }));
  assert.equal(res.status, 400);
});

test("demo_idp_token_codes_expire_after_a_minute", async () => {
  const h = harness();
  const { code } = await signInCode(h);
  h.clock.t += 61;
  assert.equal((await h.call(redeem(code))).status, 400);
});

test("demo_idp_token_refuses_other_grants_and_a_get", async () => {
  const h = harness();
  const { code } = await signInCode(h);
  const res = await h.call(redeem(code, { grant_type: "client_credentials" }));
  assert.equal(((await res.json()) as { error: string }).error, "unsupported_grant_type");
  assert.equal((await h.call(new Request(`${ISSUER}/token`))).status, 405);
});

// ---------------------------------------------------------------- state and limits

const record = (exp: number): CodeRecord => ({
  login: JAMIE,
  clientId: CLIENT_ID,
  redirectUri: REDIRECT,
  codeChallenge: "x".repeat(43),
  nonce: null,
  scope: "openid",
  authTime: 0,
  exp,
});

test("demo_idp_state_purges_expired_codes", async () => {
  const kv = new MapKV();
  const state = new DemoIdpState(kv);
  await state.issueCode("old", record(100), 50);
  await state.issueCode("new", record(1000), 500);
  assert.deepEqual([...kv.map.keys()], ["code:new"]);
});

test("demo_idp_state_limits_per_visitor_and_site_wide", async () => {
  const state = new DemoIdpState(new MapKV(), {
    perVisitor: 2,
    globalPerMinute: 3,
    windowSeconds: 600,
  });
  assert.equal(await state.allowSignIn("a", 0), true);
  assert.equal(await state.allowSignIn("a", 1), true);
  assert.equal(await state.allowSignIn("a", 2), false, "per visitor");
  assert.equal(await state.allowSignIn("b", 3), true);
  assert.equal(await state.allowSignIn("c", 4), false, "site-wide in one minute");
  assert.equal(await state.allowSignIn("c", 70), true, "a minute later");
  assert.equal(await state.allowSignIn("a", 300), false, "still inside a's window");
  assert.equal(await state.allowSignIn("a", 601), true, "a's window has passed");
});
