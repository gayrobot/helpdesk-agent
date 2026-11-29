// Test build only: test/worker-okta.test.ts. The test entry, plus a fake Okta for the
// session's token and key requests, so a whole sign-in runs in workerd. The fake's key is
// generated inside the isolate on first use. A code is the base64url of the person Okta
// "signed in"; PKCE and the client secret are checked for presence only (the unit tests
// check them for real against a stricter fake). Never deployed.
import { b64urlDecode, b64urlEncode, type KeyPair, signJws } from "../../src/identity.ts";
import { type Env, safeRoute } from "../../src/worker/routes.ts";
import { sessionObjectClass } from "../../src/worker/session-object.ts";
import { loopingClient, testTurnstile } from "./client.ts";

export { Budget } from "../../src/worker/budget-object.ts";
export { DemoIdp } from "../../src/worker/demo-idp-object.ts";

const ISSUER = "https://savory-air-test.okta.com/oauth2/aus000000000test";
let keys: Promise<KeyPair> | null = null;
const keyPair = () =>
  (keys ??= crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  ) as Promise<KeyPair>);

const fakeOkta = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const pair = await keyPair();
  if (url === `${ISSUER}/v1/keys`) {
    const { kty, n, e } = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
    return Response.json({ keys: [{ kty, n, e, kid: "k1", alg: "RS256", use: "sig" }] });
  }
  if (url !== `${ISSUER}/v1/token`) return new Response("not found", { status: 404 });
  const form = new URLSearchParams(String(init?.body));
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  if (!auth.startsWith("Basic ") || !form.get("code_verifier")) {
    return Response.json({ error: "invalid_client" }, { status: 401 });
  }
  const sub = new TextDecoder().decode(b64urlDecode(form.get("code") ?? ""));
  const now = Math.floor(Date.now() / 1000);
  const token = await signJws(
    { kid: "k1" },
    {
      iss: ISSUER,
      aud: "api://savory-air-helpdesk",
      cid: "0oasignin0000test",
      sub,
      scp: ["openid"],
      jti: `AT.${b64urlEncode(crypto.getRandomValues(new Uint8Array(8)))}`,
      iat: now,
      exp: now + 300,
    },
    pair.privateKey,
    "RS256",
  );
  return Response.json({ access_token: token, token_type: "Bearer" });
}) as typeof fetch;

export const HelpdeskSession = sessionObjectClass(
  loopingClient,
  { minReviewMs: 200, approvalTimeoutMs: 10_000 },
  { oktaFetch: fakeOkta },
);

export default {
  fetch: (request, env) =>
    safeRoute(request, env, loopingClient, { verifyTurnstile: testTurnstile }),
} satisfies ExportedHandler<Env>;
