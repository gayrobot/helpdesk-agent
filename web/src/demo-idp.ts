/**
 * The Savory Air Demo IdP (docs/okta-demo-sign-in-plan.md, step 4): a small OpenID Connect
 * provider that Okta trusts as an external identity provider for the helpdesk app only.
 * A visitor picks Jamie or Casey on a page behind Turnstile; this signs an ID token for
 * that persona; Okta links it to the existing Okta user and issues the real tokens.
 *
 * The only part that's simulated is the authentication step: anyone may be Jamie or Casey.
 * Everything else (the app sign-in policy, the session, the tokens) is Okta's.
 *
 * Routes, under `/demo-idp`:
 * - `GET /.well-known/openid-configuration`: discovery.
 * - `GET /keys`: the public signing key (JWKS).
 * - `GET /authorize`: checks Okta's request, shows the persona picker.
 * - `POST /authorize`: the picker's form. Turnstile, a per-visitor and a site-wide limit,
 *   then a single-use code back to Okta's redirect URI.
 * - `POST /token`: Okta's client id and secret, the code, the PKCE verifier; returns the
 *   ID token.
 *
 * What stops a takeover, in this file:
 * - **The persona allowlist is code** (`PERSONAS`), not a lookup in `directory.json`. No
 *   request can name anyone else: not Morgan, not the Okta administrator, not a leaver.
 *   Okta's own link filter (`helpdesk-demo-personas`) refuses anyone else again.
 * - **One client, one redirect URI**, both exact matches from configuration.
 * - **PKCE S256 required**, codes single-use and valid for 60 seconds, the client secret
 *   compared in constant time.
 * - **The signing key** is a long-lived RSA key in a Worker secret that Skylar generates
 *   and sets (`CLAUDE.md`). It never appears in a response, a log or an error; only its
 *   public half is served. Tests generate their own.
 *
 * Nothing here calls Okta. Tool handlers never import this module.
 */
import { b64urlDecode, b64urlEncode, type Key, MIN_RSA_BITS, signJws } from "./identity.ts";

export const DEMO_IDP_PATH = "/demo-idp";

/** The only people this provider ever vouches for: the two public demo personas. */
export const PERSONAS: Readonly<Record<string, { name: string; given: string; family: string }>> =
  Object.freeze({
    "jamie@example.test": { name: "Jamie Rivera", given: "Jamie", family: "Rivera" },
    "casey.nguyen@example.test": { name: "Casey Nguyen", given: "Casey", family: "Nguyen" },
  });

export const isPersona = (login: unknown): login is string =>
  typeof login === "string" && Object.hasOwn(PERSONAS, login);

export const CODE_SECONDS = 60;
export const ID_TOKEN_SECONDS = 5 * 60;
const SCOPES: ReadonlySet<string> = new Set(["openid", "email", "profile"]);
const MAX_FORM_BYTES = 16_384;
const MAX_STATE = 2048;
const MAX_NONCE = 512;
/** RFC 7636: 43 to 128 characters, unreserved only. A challenge is SHA-256, so 43. */
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const CODE = /^[A-Za-z0-9_-]{43}$/;

const utf8 = new TextEncoder();

// ---------------------------------------------------------------- signing key

export interface SigningKey {
  privateKey: Key;
  /** The public half as a JWK, with `kid`, `alg` and `use`: what `/keys` serves. */
  publicJwk: Record<string, string>;
  kid: string;
}

/**
 * The signing key from its Worker secret: an RSA private key as a JWK (JSON), at least
 * 2048 bits. `kid` is the RFC 7638 thumbprint, so a new key gets a new `kid` and Okta
 * refetches the key set. Errors never include the input.
 */
export async function loadSigningKey(secret: string): Promise<SigningKey> {
  let jwk: Record<string, unknown>;
  try {
    jwk = JSON.parse(secret);
  } catch {
    throw new Error("demo IdP signing key is not a JSON JWK");
  }
  if (!jwk || typeof jwk !== "object" || jwk.kty !== "RSA" || typeof jwk.n !== "string") {
    throw new Error("demo IdP signing key is not an RSA JWK");
  }
  for (const field of ["d", "p", "q", "dp", "dq", "qi", "e"]) {
    if (typeof jwk[field] !== "string") throw new Error("demo IdP signing key is incomplete");
  }
  const n = jwk.n as string;
  const e = jwk.e as string;
  if (b64urlDecode(n).length * 8 < MIN_RSA_BITS) throw new Error("demo IdP signing key too small");
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "RSA",
      n,
      e,
      d: jwk.d as string,
      p: jwk.p as string,
      q: jwk.q as string,
      dp: jwk.dp as string,
      dq: jwk.dq as string,
      qi: jwk.qi as string,
    },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  // RFC 7638: the required members, in lexicographic order, no whitespace.
  const thumb = await crypto.subtle.digest(
    "SHA-256",
    utf8.encode(JSON.stringify({ e, kty: "RSA", n })),
  );
  const kid = b64urlEncode(new Uint8Array(thumb));
  return { privateKey, kid, publicJwk: { kty: "RSA", n, e, kid, alg: "RS256", use: "sig" } };
}

/** A fresh RSA-2048 private key as a JWK: for Skylar's key generation and for tests. */
/** A JSON Web Key as plain JSON. */
export type Jwk = Record<string, unknown>;

export async function generateSigningJwk(): Promise<Jwk> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as { privateKey: Key };
  return (await crypto.subtle.exportKey("jwk", pair.privateKey)) as unknown as Jwk;
}

// ---------------------------------------------------------------- state: codes and limits

export interface CodeRecord {
  login: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  nonce: string | null;
  scope: string;
  authTime: number;
  exp: number;
}

/** Storage the state needs: a Durable Object's storage in the Worker, a Map in tests. */
export interface KeyValue {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
}

export interface SignInLimits {
  /** Sign-ins per visitor in `windowSeconds`. */
  perVisitor: number;
  /** Sign-ins for the whole site in one minute: below Okta's `/authorize` limit (about 60
   * a minute per client), so scripted sign-ins can't use up the org's rate limit. */
  globalPerMinute: number;
  windowSeconds: number;
}

export const DEFAULT_SIGN_IN_LIMITS: SignInLimits = {
  perVisitor: 6,
  globalPerMinute: 20,
  windowSeconds: 10 * 60,
};

/** Codes (single use) and sign-in counts. One instance for the whole site. */
export class DemoIdpState {
  private readonly kv: KeyValue;
  private readonly limits: SignInLimits;

  constructor(kv: KeyValue, limits: SignInLimits = DEFAULT_SIGN_IN_LIMITS) {
    this.kv = kv;
    this.limits = limits;
  }

  /** Stores the record under the code's hash (the code itself is never stored). */
  async issueCode(codeHash: string, record: CodeRecord, now: number): Promise<void> {
    for (const [key, old] of await this.kv.list<CodeRecord>({ prefix: "code:" })) {
      if (old.exp < now) await this.kv.delete(key);
    }
    await this.kv.put(`code:${codeHash}`, record);
  }

  /** The record, once: a second take of the same code finds nothing. */
  async takeCode(codeHash: string, now: number): Promise<CodeRecord | null> {
    const key = `code:${codeHash}`;
    const record = await this.kv.get<CodeRecord>(key);
    if (record === undefined) return null;
    await this.kv.delete(key);
    return record.exp >= now ? record : null;
  }

  /** True, and counted, if this visitor and the site are both under their limits. */
  async allowSignIn(visitor: string, now: number): Promise<boolean> {
    const vKey = `visitor:${visitor}`;
    const mine = ((await this.kv.get<number[]>(vKey)) ?? []).filter(
      (t) => t > now - this.limits.windowSeconds,
    );
    const site = ((await this.kv.get<number[]>("global")) ?? []).filter((t) => t > now - 60);
    if (mine.length >= this.limits.perVisitor || site.length >= this.limits.globalPerMinute) {
      return false;
    }
    await this.kv.put(vKey, [...mine, now]);
    await this.kv.put("global", [...site, now]);
    return true;
  }
}

// ---------------------------------------------------------------- the routes

export interface DemoIdpConfig {
  /** `https://hddemo.damiano.dev/demo-idp` on the site; Okta's IdP config names it. */
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Okta's callback for this IdP, exact. */
  redirectUri: string;
  signingKey: SigningKey;
  turnstileSiteKey: string;
}

export interface DemoIdpDeps {
  config: DemoIdpConfig;
  issueCode(codeHash: string, record: CodeRecord): Promise<void>;
  takeCode(codeHash: string): Promise<CodeRecord | null>;
  allowSignIn(): Promise<boolean>;
  verifyTurnstile(token: unknown): Promise<boolean>;
  /** Seconds since the epoch. */
  now(): number;
}

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };
const BASE_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "cross-origin",
  ...NO_STORE,
};

function jsonReply(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...BASE_HEADERS, ...extra },
  });
}

/** The picker's CSP: Turnstile's script and frame, our stylesheet, and a form that posts
 * here and redirects to Okta only. */
function pickerCsp(redirectUri: string): string {
  const okta = new URL(redirectUri).origin;
  return (
    "default-src 'none'; script-src https://challenges.cloudflare.com; " +
    "frame-src https://challenges.cloudflare.com; style-src 'self'; img-src 'self'; " +
    `base-uri 'none'; form-action 'self' ${okta}; frame-ancestors 'none'`
  );
}

function htmlReply(
  status: number,
  body: string,
  csp: string,
  referrer: "no-referrer" | "same-origin" = "no-referrer",
): Response {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      ...BASE_HEADERS,
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": csp,
      // The picker only: under no-referrer a browser's form POST carries `Origin: null`,
      // and the same-origin check on that POST would refuse every real visitor.
      "Referrer-Policy": referrer,
    },
  });
}

const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string,
  );

const ERROR_CSP =
  "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function errorPage(status: number, message: string): Response {
  return htmlReply(
    status,
    page("Sign-in refused", `<p>${escapeHtml(message)}</p><p><a href="/">Back to the demo</a></p>`),
    ERROR_CSP,
  );
}

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/lab/tokens.css">
<link rel="stylesheet" href="/lab/components.css">
<link rel="stylesheet" href="/style.css">
</head>
<body class="lab-page">
<main class="page-body">
<h1>${escapeHtml(title)}</h1>
${body}
</main>
</body>
</html>
`;
}

/** The parameters Okta sends to `/authorize`, checked. */
interface AuthorizeRequest {
  redirectUri: string;
  state: string;
  nonce: string | null;
  codeChallenge: string;
  scope: string;
  loginHint: string | null;
}

/** Checks an authorize request; a string is the reason it's refused. Errors are shown on
 * this site, never sent to an unchecked redirect URI. */
function checkAuthorize(params: URLSearchParams, config: DemoIdpConfig): AuthorizeRequest | string {
  for (const name of params.keys()) {
    if (params.getAll(name).length > 1) return `The parameter ${name} appears twice.`;
  }
  const get = (name: string) => params.get(name);
  if (get("client_id") !== config.clientId) return "Unknown client.";
  if (get("redirect_uri") !== config.redirectUri) return "Unknown redirect URI.";
  if (get("response_type") !== "code") return "Only the authorization code flow is supported.";
  const mode = get("response_mode");
  if (mode !== null && mode !== "query") return "Only response_mode=query is supported.";
  const scopes = (get("scope") ?? "").split(" ").filter(Boolean);
  if (!scopes.includes("openid")) return "The openid scope is required.";
  if (scopes.some((s) => !SCOPES.has(s))) return "Unsupported scope.";
  if (get("code_challenge_method") !== "S256") return "PKCE with S256 is required.";
  const challenge = get("code_challenge") ?? "";
  if (!CHALLENGE.test(challenge)) return "PKCE with S256 is required.";
  const state = get("state") ?? "";
  if (!state || state.length > MAX_STATE) return "A state parameter is required.";
  const nonce = get("nonce");
  if (nonce !== null && (!nonce || nonce.length > MAX_NONCE)) return "Bad nonce.";
  const hint = get("login_hint");
  return {
    redirectUri: config.redirectUri,
    state,
    nonce,
    codeChallenge: challenge,
    scope: [...new Set(scopes)].join(" "),
    loginHint: isPersona(hint) ? hint : null,
  };
}

/** The OAuth parameters the picker's form carries back. */
const CARRIED = [
  "client_id",
  "redirect_uri",
  "response_type",
  "response_mode",
  "scope",
  "state",
  "nonce",
  "code_challenge",
  "code_challenge_method",
  "login_hint",
] as const;

/**
 * Okta's IdP signs its authorize request by default (`request_signature_scope = REQUEST`,
 * HS256 keyed with the client secret: OIDC Core §6.1 and §10.1), sending the parameters
 * as a `request` JWT. This checks the HMAC and returns plain parameters, which then pass
 * the same checks as an unsigned request. A parameter given both in the URL and in the
 * request object must agree. Without a `request`, the URL's parameters are used as they are.
 */
export async function unpackRequestObject(
  params: URLSearchParams,
  config: DemoIdpConfig,
  now: number,
): Promise<URLSearchParams | string> {
  const jwt = params.get("request");
  if (params.has("request_uri")) return "request_uri is not supported.";
  if (jwt === null) return params;
  if (params.getAll("request").length > 1) return "The parameter request appears twice.";
  const parts = jwt.split(".");
  if (parts.length !== 3) return "The request object isn't a signed JWT.";
  const [h, p, sig] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  let signature: Uint8Array;
  try {
    header = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(b64urlDecode(h)),
    );
    claims = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(b64urlDecode(p)),
    );
    signature = b64urlDecode(sig);
  } catch {
    return "The request object isn't valid base64url JSON.";
  }
  if (!header || typeof header !== "object" || header.alg !== "HS256") {
    return "The request object must be signed with HS256.";
  }
  if (!claims || typeof claims !== "object" || Array.isArray(claims)) {
    return "The request object's claims aren't a JSON object.";
  }
  const key = await crypto.subtle.importKey(
    "raw",
    utf8.encode(config.clientSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const ok = await crypto.subtle.verify("HMAC", key, signature, utf8.encode(`${h}.${p}`));
  if (!ok) return "The request object's signature doesn't match.";
  if (claims.iss !== undefined && claims.iss !== config.clientId) {
    return "The request object's iss isn't this client.";
  }
  if (claims.aud !== undefined) {
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(config.issuer)) return "The request object's aud isn't this issuer.";
  }
  if (typeof claims.exp === "number" && claims.exp + 30 < now)
    return "The request object has expired.";
  const out = new URLSearchParams();
  for (const name of CARRIED) {
    const inUrl = params.get(name);
    const inJwt = claims[name];
    if (inJwt !== undefined && typeof inJwt !== "string") {
      return `The request object's ${name} isn't a string.`;
    }
    if (inUrl !== null && inJwt !== undefined && inUrl !== inJwt) {
      return `The parameter ${name} differs between the URL and the request object.`;
    }
    const value = (inJwt as string | undefined) ?? inUrl;
    if (value !== null) out.set(name, value);
  }
  return out;
}

function picker(
  params: URLSearchParams,
  req: AuthorizeRequest,
  config: DemoIdpConfig,
  notice = "",
) {
  const hidden = CARRIED.filter((n) => params.get(n) !== null)
    .map((n) => `<input type="hidden" name="${n}" value="${escapeHtml(params.get(n) as string)}">`)
    .join("\n");
  const buttons = Object.entries(PERSONAS)
    .map(
      ([login, p]) =>
        `<button class="lab-btn" type="submit" name="persona" value="${escapeHtml(login)}"${
          req.loginHint === login ? " autofocus" : ""
        }>Continue as ${escapeHtml(p.name)}</button>`,
    )
    .join("\n");
  const body = `<p class="lede">This is the Savory Air demo sign-in. Anyone can be Jamie or Casey:
the sign-in step is simulated. Okta still runs the policy, the session and every token.</p>
${notice ? `<p class="note" role="alert">${escapeHtml(notice)}</p>` : ""}
<form class="card" method="post" action="${DEMO_IDP_PATH}/authorize">
${hidden}
<div class="cf-turnstile" data-sitekey="${escapeHtml(config.turnstileSiteKey)}"></div>
${buttons}
</form>
<p class="note">Morgan's admin side uses Okta's own password sign-in, not this page.</p>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`;
  return htmlReply(
    200,
    page("Sign in to the Savory Air helpdesk demo", body),
    pickerCsp(config.redirectUri),
    "same-origin",
  );
}

async function sha256b64(text: string): Promise<string> {
  return b64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(text))));
}

/** Constant-time comparison of two secrets, by their SHA-256 (so lengths don't leak). */
async function secretEqual(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all(
    [a, b].map((s) => crypto.subtle.digest("SHA-256", utf8.encode(s))),
  );
  const xa = new Uint8Array(x as ArrayBuffer);
  const ya = new Uint8Array(y as ArrayBuffer);
  let diff = 0;
  for (let i = 0; i < xa.length; i++) diff |= (xa[i] as number) ^ (ya[i] as number);
  return diff === 0;
}

async function readForm(request: Request): Promise<URLSearchParams | null> {
  const ctype = (request.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (ctype !== "application/x-www-form-urlencoded") return null;
  if (Number(request.headers.get("Content-Length") ?? "0") > MAX_FORM_BYTES) return null;
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > MAX_FORM_BYTES) return null;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
  return new URLSearchParams(text);
}

/** Discovery, for anyone who looks. Okta itself uses the endpoints in its IdP config. */
export function discovery(issuer: string): Record<string, unknown> {
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    jwks_uri: `${issuer}/keys`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["RS256"],
    scopes_supported: [...SCOPES],
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
    code_challenge_methods_supported: ["S256"],
    claims_supported: [
      "iss",
      "sub",
      "aud",
      "exp",
      "iat",
      "auth_time",
      "nonce",
      "email",
      "email_verified",
      "name",
      "given_name",
      "family_name",
      "preferred_username",
    ],
  };
}

/** Requests under `/demo-idp`. The caller has checked the Host header. */
export async function handleDemoIdp(request: Request, deps: DemoIdpDeps): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.slice(DEMO_IDP_PATH.length);
  const { config } = deps;

  if (path === "/.well-known/openid-configuration" && request.method === "GET") {
    return jsonReply(200, discovery(config.issuer));
  }
  if (path === "/keys" && request.method === "GET") {
    return jsonReply(200, { keys: [config.signingKey.publicJwk] });
  }
  if (path === "/authorize" && request.method === "GET") {
    const params = await unpackRequestObject(url.searchParams, config, deps.now());
    if (typeof params === "string") return errorPage(400, params);
    const req = checkAuthorize(params, config);
    if (typeof req === "string") return errorPage(400, req);
    return picker(params, req, config);
  }
  if (path === "/authorize" && request.method === "POST") {
    return authorizePost(request, deps);
  }
  if (path === "/token") {
    if (request.method !== "POST") return jsonReply(405, { error: "invalid_request" });
    return token(request, deps);
  }
  return jsonReply(404, { error: "not_found" });
}

async function authorizePost(request: Request, deps: DemoIdpDeps): Promise<Response> {
  const { config } = deps;
  // The picker's own page only: against a login-CSRF that signs a visitor in as a persona.
  if (request.headers.get("Origin") !== new URL(request.url).origin) {
    return errorPage(403, "This sign-in didn't come from the demo's own page.");
  }
  const form = await readForm(request);
  if (form === null) return errorPage(400, "Bad request.");
  const persona = form.get("persona");
  const turnstileToken = form.get("cf-turnstile-response");
  const oauth = new URLSearchParams();
  for (const name of CARRIED) for (const v of form.getAll(name)) oauth.append(name, v);
  const req = checkAuthorize(oauth, config);
  if (typeof req === "string") return errorPage(400, req);
  if (!isPersona(persona) || form.getAll("persona").length !== 1) {
    return errorPage(400, "Pick Jamie or Casey.");
  }
  if (!(await deps.verifyTurnstile(turnstileToken))) {
    return picker(oauth, req, config, "The bot check didn't pass. Please try again.");
  }
  if (!(await deps.allowSignIn())) {
    return errorPage(429, "Too many demo sign-ins right now. Please try again in a few minutes.");
  }
  const now = deps.now();
  const code = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
  await deps.issueCode(await sha256b64(code), {
    login: persona,
    clientId: config.clientId,
    redirectUri: req.redirectUri,
    codeChallenge: req.codeChallenge,
    nonce: req.nonce,
    scope: req.scope,
    authTime: now,
    exp: now + CODE_SECONDS,
  });
  const target = new URL(req.redirectUri);
  target.searchParams.set("code", code);
  target.searchParams.set("state", req.state);
  return new Response(null, {
    status: 303,
    headers: { Location: target.toString(), ...BASE_HEADERS },
  });
}

/** RFC 6749 §2.3.1: Basic credentials are form-urlencoded before base64. */
function basicCredentials(header: string): { id: string; secret: string } | null {
  const match = /^Basic ([A-Za-z0-9+/=]+)$/.exec(header);
  if (!match) return null;
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      Uint8Array.from(atob(match[1] as string), (c) => c.charCodeAt(0)),
    );
  } catch {
    return null;
  }
  const colon = decoded.indexOf(":");
  if (colon < 0) return null;
  try {
    return {
      id: decodeURIComponent(decoded.slice(0, colon).replace(/\+/g, " ")),
      secret: decodeURIComponent(decoded.slice(colon + 1).replace(/\+/g, " ")),
    };
  } catch {
    return null;
  }
}

const invalidClient = () =>
  jsonReply(401, { error: "invalid_client" }, { "WWW-Authenticate": 'Basic realm="demo-idp"' });
const tokenError = (error: string) => jsonReply(400, { error });

async function token(request: Request, deps: DemoIdpDeps): Promise<Response> {
  const { config } = deps;
  const form = await readForm(request);
  if (form === null) return tokenError("invalid_request");
  for (const name of form.keys()) {
    if (form.getAll(name).length > 1) return tokenError("invalid_request");
  }

  // Client authentication: Basic or the form body, exactly one.
  const header = request.headers.get("Authorization");
  const inBody = form.has("client_secret");
  if (header !== null && inBody) return tokenError("invalid_request");
  let client: { id: string; secret: string } | null;
  if (header !== null) client = basicCredentials(header);
  else if (inBody)
    client = { id: form.get("client_id") ?? "", secret: form.get("client_secret") ?? "" };
  else client = null;
  if (client === null) return invalidClient();
  const bodyId = form.get("client_id");
  if (bodyId !== null && bodyId !== client.id) return invalidClient();
  const idOk = client.id === config.clientId;
  const secretOk = await secretEqual(client.secret, config.clientSecret);
  if (!idOk || !secretOk) return invalidClient();

  if (form.get("grant_type") !== "authorization_code") return tokenError("unsupported_grant_type");
  const code = form.get("code") ?? "";
  const verifier = form.get("code_verifier") ?? "";
  if (!CODE.test(code) || !VERIFIER.test(verifier)) return tokenError("invalid_grant");

  const now = deps.now();
  // Taken before any other check: a code is spent by its first use, right or wrong.
  const record = await deps.takeCode(await sha256b64(code));
  if (record === null) return tokenError("invalid_grant");
  if (record.clientId !== client.id) return tokenError("invalid_grant");
  if (form.get("redirect_uri") !== record.redirectUri) return tokenError("invalid_grant");
  if ((await sha256b64(verifier)) !== record.codeChallenge) return tokenError("invalid_grant");
  if (!isPersona(record.login)) return tokenError("invalid_grant");

  const persona = PERSONAS[record.login] as (typeof PERSONAS)[string];
  const claims: Record<string, unknown> = {
    iss: config.issuer,
    sub: record.login,
    aud: config.clientId,
    iat: now,
    exp: now + ID_TOKEN_SECONDS,
    auth_time: record.authTime,
    email: record.login,
    email_verified: true,
    preferred_username: record.login,
    name: persona.name,
    given_name: persona.given,
    family_name: persona.family,
  };
  if (record.nonce !== null) claims.nonce = record.nonce;
  const idToken = await signJws(
    { kid: config.signingKey.kid, typ: "JWT" },
    claims,
    config.signingKey.privateKey,
    "RS256",
  );
  return jsonReply(200, {
    id_token: idToken,
    // Okta needs an access token in the reply; this one opens nothing (there's no
    // userinfo or other resource here that accepts it).
    access_token: b64urlEncode(crypto.getRandomValues(new Uint8Array(32))),
    token_type: "Bearer",
    expires_in: ID_TOKEN_SECONDS,
    scope: record.scope,
  });
}
