/**
 * Tier 3 sign-in through Okta (docs/okta-demo-sign-in-plan.md, step 5): OIDC Authorization
 * Code with PKCE against the `Savory Air Helpdesk` app, then the access token checked by
 * `OktaSubjectVerifier` with Okta's keys.
 *
 * - **Who:** three personas, each with a fixed way in. Jamie and Casey come through the
 *   Savory Air Demo IdP (`idp=` on `/authorize`): anyone can be them, and the page says so.
 *   Morgan comes through Okta's own password sign-in only; Skylar shares that password.
 * - **The person is checked, not assumed:** the token's `sub` must be the persona the
 *   visitor picked when the sign-in started. Okta keeps its own browser session, so a
 *   second sign-in can come back as the first person; that is refused, not swapped in.
 * - **The right side** (approvals) takes only an `it-support` member. It's the admin side
 *   only for Morgan: a `directory-admins` member who started a password sign-in. The demo
 *   IdP can't produce Morgan anyway (its allowlist and Okta's link filter both refuse).
 *   Okta's `idp` and `amr` claims aren't relied on until a live sign-in confirms them.
 * - **Nothing secret leaves the server:** the client secret goes only to Okta's token
 *   endpoint over HTTP Basic, the access token stays in the session's memory, and the page
 *   gets an opaque handle. Logs get the token's `jti`, never the token.
 *
 * The token endpoint is derived from the checked issuer URL, never from a discovery
 * document, a token or a request.
 */
import type { Side } from "./demo.ts";
import type { Directory } from "./directory.ts";
import {
  b64urlDecode,
  b64urlEncode,
  type KeySet,
  OktaSubjectVerifier,
  parseClaims,
  TokenError,
} from "./identity.ts";
import { JwksKeySet, oktaIssuer } from "./okta.ts";

export type SignInMethod = "demo-idp" | "password";

export interface OktaPersona {
  name: string;
  method: SignInMethod;
}

/**
 * The only people tier 3 signs in, and how each one must come in. Matches the Okta
 * subset (okta-terraform, directory.tf) and the demo IdP's allowlist.
 */
export const OKTA_PERSONAS: Readonly<Record<string, OktaPersona>> = Object.freeze({
  "jamie@example.test": { name: "Jamie Rivera", method: "demo-idp" },
  "casey.nguyen@example.test": { name: "Casey Nguyen", method: "demo-idp" },
  "morgan.hale@example.test": { name: "Morgan Hale", method: "password" },
});

export const ADMIN_GROUP = "directory-admins";
const HELPDESK_GROUP = "it-support";

export type Role = "requester" | "helpdesk" | "admin";

/** Which personas each side offers, from the stock directory. */
export function oktaPersonas(
  directory: Directory,
): Record<Side, Array<OktaPersona & { email: string; role: Role }>> {
  const out: Record<Side, Array<OktaPersona & { email: string; role: Role }>> = {
    requester: [],
    helpdesk: [],
  };
  for (const [email, persona] of Object.entries(OKTA_PERSONAS)) {
    const user = directory.findUser(email);
    if (user?.status !== "active") continue;
    out.requester.push({ email, ...persona, role: "requester" });
    const role = rightSideRole(directory, email, persona.method);
    if (role) out.helpdesk.push({ email, ...persona, role });
  }
  return out;
}

/** The right side's role for a persona, or null if it may not take that side. */
export function rightSideRole(
  directory: Directory,
  email: string,
  method: SignInMethod,
): "helpdesk" | "admin" | null {
  const user = directory.findUser(email);
  if (user?.status !== "active" || !user.groups.includes(HELPDESK_GROUP)) return null;
  return user.groups.includes(ADMIN_GROUP) && method === "password" ? "admin" : "helpdesk";
}

// ---------------------------------------------------------------- configuration

export interface OktaSignInConfig {
  /** The custom authorization server (okta-terraform output `issuer`). */
  issuer: string;
  /** Its audience (`audience`). */
  audience: string;
  /** The sign-in app (`sign_in_client_id`) and its secret (a Worker secret Skylar sets). */
  clientId: string;
  clientSecret: string;
  /** Exactly the redirect URI registered on the app. */
  redirectUri: string;
  /** The Savory Air Demo IdP's id in Okta (`demo_idp_id`). */
  demoIdpId: string;
  /** The longest access token lifetime accepted, in seconds (the access policy's value). */
  maxLifetimeSeconds: number;
}

export interface OktaSignInEnv {
  OKTA_ISSUER?: string;
  OKTA_AUDIENCE?: string;
  OKTA_SIGN_IN_CLIENT_ID?: string;
  OKTA_SIGN_IN_REDIRECT_URI?: string;
  OKTA_DEMO_IDP_ID?: string;
  OKTA_TOKEN_MAX_SECONDS?: string;
  /** The one secret: Skylar sets it; never logged, never sent anywhere but Okta. */
  OKTA_SIGN_IN_CLIENT_SECRET?: string;
}

const OKTA_ID = /^[A-Za-z0-9]{8,64}$/;

/** The configuration, or null (sign-in off) unless every piece is set and well formed. */
export function oktaSignInConfig(env: OktaSignInEnv): OktaSignInConfig | null {
  const {
    OKTA_ISSUER: issuer,
    OKTA_AUDIENCE: audience,
    OKTA_SIGN_IN_CLIENT_ID: clientId,
    OKTA_SIGN_IN_CLIENT_SECRET: clientSecret,
    OKTA_SIGN_IN_REDIRECT_URI: redirectUri,
    OKTA_DEMO_IDP_ID: demoIdpId,
  } = env;
  if (!issuer || !audience || !clientId || !clientSecret || !redirectUri || !demoIdpId) return null;
  try {
    oktaIssuer(issuer);
    const redirect = new URL(redirectUri);
    const loopback = redirect.hostname === "127.0.0.1" || redirect.hostname === "localhost";
    if (redirect.protocol !== "https:" && !loopback) return null;
  } catch {
    return null;
  }
  if (!OKTA_ID.test(clientId) || !OKTA_ID.test(demoIdpId)) return null;
  const max = Number(env.OKTA_TOKEN_MAX_SECONDS ?? "300");
  if (!Number.isInteger(max) || max < 60 || max > 86_400) return null;
  return {
    issuer,
    audience,
    clientId,
    clientSecret,
    redirectUri,
    demoIdpId,
    maxLifetimeSeconds: max,
  };
}

// ---------------------------------------------------------------- starting a sign-in

/** How long a started sign-in waits for Okta's callback. */
export const PENDING_SECONDS = 10 * 60;
/** `state`: the session's id, a dot, 32 random bytes (base64url). */
export const STATE_PATTERN = /^([0-9a-f]{64})\.([A-Za-z0-9_-]{43})$/;

/** What the session keeps between the start and Okta's callback (single use). */
export interface PendingSignIn {
  side: Side;
  email: string;
  method: SignInMethod;
  /** The PKCE verifier: useless without the code and the client secret. */
  verifier: string;
  /** SHA-256 of the page's handle for this side, activated by a good callback. */
  handleHash: string;
  exp: number;
}

const random = (bytes: number) => b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));

export async function sha256(text: string): Promise<string> {
  return b64urlEncode(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
  );
}

/**
 * A new sign-in for `email` on `side` in session `sessionId`. Returns Okta's authorize URL,
 * the `state` (also the browser's cookie), the page's handle, and what to keep pending.
 * The caller has already checked the persona may take that side.
 */
export async function beginSignIn(
  config: OktaSignInConfig,
  sessionId: string,
  side: Side,
  email: string,
  now: number,
): Promise<{ url: string; state: string; handle: string; pending: PendingSignIn }> {
  const persona = OKTA_PERSONAS[email];
  if (!persona) throw new Error("not an Okta persona");
  const state = `${sessionId}.${random(32)}`;
  if (!STATE_PATTERN.test(state)) throw new Error("bad session id");
  const verifier = random(32);
  const handle = random(32);
  const params = new URLSearchParams({
    client_id: config.clientId,
    response_type: "code",
    scope: "openid",
    redirect_uri: config.redirectUri,
    state,
    nonce: random(16),
    code_challenge: await sha256(verifier),
    code_challenge_method: "S256",
    login_hint: email,
    // Ask Okta for a fresh sign-in, so a second persona isn't answered from the first
    // one's Okta session. The `sub` check at the callback is what actually holds.
    prompt: "login",
  });
  if (persona.method === "demo-idp") params.set("idp", config.demoIdpId);
  return {
    url: `${oktaIssuer(config.issuer)}/v1/authorize?${params}`,
    state,
    handle,
    pending: {
      side,
      email,
      method: persona.method,
      verifier,
      handleHash: await sha256(handle),
      exp: now + PENDING_SECONDS,
    },
  };
}

// ---------------------------------------------------------------- finishing a sign-in

/** A refusal at the callback; `code` is a fixed word the page explains, never Okta's text. */
export class SignInRefused extends Error {
  readonly code: string;
  /** Extra fields for the sign-in log: fixed words and numbers only, never Okta's text. */
  readonly detail: Record<string, string | number>;
  constructor(code: string, detail: Record<string, string | number> = {}) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

/** OAuth error codes are short fixed words (RFC 6749 §5.2); anything else isn't logged. */
const OAUTH_ERROR = /^[a-z_]{1,64}$/;

/** Okta's HTTP status and OAuth `error` code from a failed token reply, for the log. */
function tokenFailure(status: number, text: string): Record<string, string | number> {
  const detail: Record<string, string | number> = { okta_status: status };
  try {
    const error = (JSON.parse(text) as { error?: unknown } | null)?.error;
    if (typeof error === "string" && OAUTH_ERROR.test(error)) detail.okta_error = error;
  } catch {
    // Not JSON: the status alone.
  }
  return detail;
}

export interface VerifiedSignIn {
  email: string;
  jti: string;
  exp: number;
  /** The Okta access token: kept in memory for the agent's token exchange, never shown. */
  token: string;
  /**
   * The ID token's `idp` and `amr`, recorded so a live sign-in shows what Okta sends for
   * each way in. Nothing decides on them yet. The ID token came straight from Okta's token
   * endpoint over TLS (OIDC Core 3.1.3.7), and only these two claims are read.
   */
  evidence: { idp: string | null; amr: string[] | null };
}

function idTokenEvidence(idToken: unknown): VerifiedSignIn["evidence"] {
  const none = { idp: null, amr: null };
  if (typeof idToken !== "string" || idToken.length > 8192) return none;
  try {
    const claims = parseClaims(b64urlDecode(idToken.split(".")[1] ?? ""));
    const idp = typeof claims.idp === "string" ? claims.idp.slice(0, 64) : null;
    const amr =
      Array.isArray(claims.amr) && claims.amr.every((m) => typeof m === "string")
        ? (claims.amr as string[]).slice(0, 8).map((m) => m.slice(0, 32))
        : null;
    return { idp, amr };
  } catch {
    return none;
  }
}

const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const CODE_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;

/** One JWKS cache per issuer per isolate. */
const keySets = new Map<string, JwksKeySet>();
export function oktaKeys(issuer: string, fetcher: typeof fetch): KeySet {
  let keys = keySets.get(issuer);
  if (!keys) {
    keys = new JwksKeySet({ issuer, fetch: fetcher });
    keySets.set(issuer, keys);
  }
  return keys;
}

/** HTTP Basic for client_secret_basic: each part form-encoded first (RFC 6749, 2.3.1). */
function basicAuth(id: string, secret: string): string {
  const enc = (s: string) => encodeURIComponent(s).replace(/%20/g, "+");
  return `Basic ${btoa(`${enc(id)}:${enc(secret)}`)}`;
}

/**
 * Redeem Okta's code (with the PKCE verifier and the client secret), verify the access
 * token, and check it names the persona this sign-in was started for.
 */
export async function finishSignIn(
  config: OktaSignInConfig,
  pending: PendingSignIn,
  code: unknown,
  deps: { fetch: typeof fetch; keys: KeySet; now: () => number },
): Promise<VerifiedSignIn> {
  if (typeof code !== "string" || !CODE_PATTERN.test(code)) throw new SignInRefused("bad_code");
  let body: unknown;
  let failure: Record<string, string | number> = {};
  try {
    const res = await deps.fetch(`${oktaIssuer(config.issuer)}/v1/token`, {
      method: "POST",
      // Workers refuse "error"; "manual" returns a 3xx, which !res.ok refuses.
      redirect: "manual",
      headers: {
        authorization: basicAuth(config.clientId, config.clientSecret),
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: config.redirectUri,
        code_verifier: pending.verifier,
      }).toString(),
    });
    const text = await res.text();
    if (text.length > MAX_TOKEN_RESPONSE_BYTES) throw new Error();
    if (!res.ok) {
      failure = tokenFailure(res.status, text);
      throw new Error();
    }
    body = JSON.parse(text);
  } catch {
    throw new SignInRefused("token_failed", failure);
  }
  const token = (body as { access_token?: unknown } | null)?.access_token;
  if (typeof token !== "string" || !token || token.length > 8192) {
    throw new SignInRefused("token_failed");
  }
  const verifier = new OktaSubjectVerifier({
    issuer: config.issuer,
    audience: config.audience,
    clientId: config.clientId,
    keys: deps.keys,
    maxLifetimeSeconds: config.maxLifetimeSeconds,
    now: deps.now,
  });
  let sub: string;
  let jti: string;
  try {
    ({ sub, jti } = await verifier.verify(token));
  } catch (exc) {
    if (exc instanceof TokenError) throw new SignInRefused("token_invalid");
    throw exc;
  }
  if (sub.toLowerCase() !== pending.email) throw new SignInRefused("wrong_person");
  // Verified above, so reading the expiry back out is safe.
  const claims = parseClaims(b64urlDecode(token.split(".")[1] as string));
  return {
    email: pending.email,
    jti,
    exp: claims.exp as number,
    token,
    evidence: idTokenEvidence((body as { id_token?: unknown }).id_token),
  };
}
