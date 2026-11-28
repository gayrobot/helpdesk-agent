// The demo IdP end to end in workerd (test/worker/wrangler.idp.jsonc): Okta's side of the
// flow played by this test, against the real router and Durable Object. The client secret
// and signing key are generated here and reach the Worker as required secrets through
// this process's environment.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { generateSigningJwk, loadSigningKey } from "../src/demo-idp.ts";
import { b64urlEncode, parseClaims, verifyJwsSignature } from "../src/identity.ts";
import { HOST, startLocalWorker } from "../src/node/dev-worker.ts";

const CONFIG = new URL("./worker/wrangler.idp.jsonc", import.meta.url).pathname;
const REDIRECT = "https://org.example.test/oauth2/v1/authorize/callback";
const CLIENT_ID = "okta-savory-air";
const SECRET = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
const JWK = await generateSigningJwk();
const state = mkdtempSync(join(tmpdir(), "helpdesk-idp-"));
let worker: Awaited<ReturnType<typeof startLocalWorker>>;
let origin = "";

before(async () => {
  process.env.DEMO_IDP_CLIENT_SECRET = SECRET;
  process.env.DEMO_IDP_SIGNING_KEY = JSON.stringify(JWK);
  worker = await startLocalWorker(0, CONFIG, state);
  origin = `http://${HOST}:${(await worker.url).port}`;
});

after(async () => {
  delete process.env.DEMO_IDP_CLIENT_SECRET;
  delete process.env.DEMO_IDP_SIGNING_KEY;
  await worker?.dispose();
  rmSync(state, { recursive: true, force: true });
});

const issuer = () => `${origin}/demo-idp`;
const verifier = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
const challenge = async () =>
  b64urlEncode(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
  );

async function oauthParams() {
  return new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    response_type: "code",
    scope: "openid email profile",
    state: "s-1",
    nonce: "n-1",
    code_challenge: await challenge(),
    code_challenge_method: "S256",
  });
}

async function signIn(persona: string, turnstile = "test-human") {
  const form = await oauthParams();
  form.set("persona", persona);
  form.set("cf-turnstile-response", turnstile);
  return fetch(`${issuer()}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: origin },
    body: form.toString(),
  });
}

const redeem = (code: string) =>
  fetch(`${issuer()}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
      client_id: CLIENT_ID,
      client_secret: SECRET,
    }).toString(),
  });

test("worker_demo_idp_serves_discovery_and_the_public_key", async () => {
  const d = (await (await fetch(`${issuer()}/.well-known/openid-configuration`)).json()) as Record<
    string,
    unknown
  >;
  assert.equal(d.issuer, issuer());
  const keys = (await (await fetch(`${issuer()}/keys`)).json()) as {
    keys: Record<string, unknown>[];
  };
  assert.equal(keys.keys[0]?.kid, (await loadSigningKey(JSON.stringify(JWK))).kid);
  assert.equal("d" in (keys.keys[0] ?? {}), false);
});

test("worker_demo_idp_shows_the_picker", async () => {
  const res = await fetch(`${issuer()}/authorize?${await oauthParams()}`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Continue as Jamie Rivera/);
});

test("worker_demo_idp_full_flow_and_single_use_code", async () => {
  const res = await signIn("jamie@example.test");
  assert.equal(res.status, 303);
  const location = new URL(res.headers.get("Location") ?? "");
  assert.equal(`${location.origin}${location.pathname}`, REDIRECT);
  const code = location.searchParams.get("code") ?? "";
  const tok = await redeem(code);
  assert.equal(tok.status, 200);
  const body = (await tok.json()) as { id_token: string };
  const pub = (await loadSigningKey(JSON.stringify(JWK))).publicJwk;
  const key = await crypto.subtle.importKey(
    "jwk",
    pub,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const claims = parseClaims((await verifyJwsSignature(body.id_token, key, "RS256")).payload);
  assert.equal(claims.email, "jamie@example.test");
  assert.equal(claims.iss, issuer());
  assert.equal((await redeem(code)).status, 400, "the Durable Object spends the code");
});

test("worker_demo_idp_refuses_morgan_and_a_failed_bot_check", async () => {
  assert.equal((await signIn("morgan.hale@example.test")).status, 400);
  const res = await signIn("casey.nguyen@example.test", "bot");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Location"), null);
});

test("worker_demo_idp_refuses_another_host", async () => {
  const { request } = await import("node:http");
  const status = await new Promise<number>((resolve, reject) => {
    const url = new URL(`${issuer()}/keys`);
    const req = request(
      { host: HOST, port: url.port, path: url.pathname, headers: { Host: "evil.example.test" } },
      (r) => {
        r.resume();
        resolve(r.statusCode ?? 0);
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(status, 403);
});
