/**
 * The Worker's router. Static files (public/) are served by the assets binding; only /api/*
 * reaches here.
 *
 * Public (tier 1): GET /api/config, GET /api/health, POST /api/ask.
 * The demo IdP (Okta's external identity provider for Jamie and Casey): /demo-idp/*,
 * src/demo-idp.ts. Off unless its client secret and signing key are set.
 * Tier 2 (the split-screen demo): POST /api/sessions, and the session API in
 * `TIER2_ROUTES` forwarded to each session's Durable Object. Public only while
 * `TIER2_PUBLIC` is true; any other /api/ path is 404 on the public hostname.
 * Tier 3 (Okta sign-in, src/tier3.ts): POST /api/sessions with `kind: "okta"`, the same
 * session API, and GET /auth/callback. Off unless Okta's configuration and the sign-in
 * app's client secret are set.
 */
import { hostOk, isLocal, json, originOk, readJson, SESSION_HEADER, tokenHash } from "../api.ts";
import { type AskResult, askRunbooks, handleAsk } from "../ask.ts";
import type { Reservation } from "../budget.ts";
import { visitorKey } from "../budget.ts";
import { bundledAclRetriever, bundledChunks } from "../bundled.ts";
import type { MessagesClient } from "../client.ts";
import { handleNewSession } from "../demo.ts";
import {
  type CodeRecord,
  DEMO_IDP_PATH,
  handleDemoIdp,
  loadSigningKey,
  type SigningKey,
} from "../demo-idp.ts";
import { Directory } from "../directory.ts";
import { DevIssuer, type IssuerKind } from "../identity.ts";
import type { OktaExchangeEnv } from "../okta-exchange.ts";
import { type OktaSignInEnv, oktaSignInConfig, STATE_PATTERN } from "../okta-sign-in.ts";
import { BadRequest, timingSafeEqual } from "../session.ts";
import { clearStateCookie, readStateCookie } from "../tier3.ts";
import { verifyTurnstile } from "../turnstile.ts";
import { BUDGET_NAME } from "./budget-object.ts";
import { DEMO_IDP_NAME } from "./demo-idp-object.ts";

export interface BudgetRpc {
  reserveAsk(visitor: string, worstUsd: number): Promise<Reservation>;
  reserveTicket(visitor: string, worstUsd: number): Promise<Reservation>;
  settle(id: string, actualUsd: number): Promise<void>;
  allowSession(visitor: string): Promise<boolean>;
}

export interface DemoIdpRpc {
  issueCode(codeHash: string, record: CodeRecord, now: number): Promise<void>;
  takeCode(codeHash: string, now: number): Promise<CodeRecord | null>;
  allowSignIn(visitor: string, now: number): Promise<boolean>;
}

export interface SessionRpc {
  init(hash: string, kind?: IssuerKind): Promise<boolean>;
  finishOktaSignIn(
    state: string,
    code: string | null,
    oktaError: string | null,
  ): Promise<{ ok: true; side: string } | { ok: false; reason: string }>;
}

export interface Env extends OktaSignInEnv, OktaExchangeEnv {
  SESSIONS: DurableObjectNamespace<SessionRpc & Rpc.DurableObjectBranded>;
  BUDGET: DurableObjectNamespace<BudgetRpc & Rpc.DurableObjectBranded>;
  ASSETS: Fetcher;
  /** The public hostname, e.g. hddemo.damiano.dev. */
  SITE_HOSTNAME?: string;
  TURNSTILE_SITEKEY?: string;
  /** Secrets. MODEL_CALLS must be exactly "on" for any model call (unset means off). */
  MODEL_CALLS?: string;
  TURNSTILE_SECRET?: string;
  VISITOR_SALT?: string;
  /** The demo IdP (src/demo-idp.ts). Off (503) unless all four are set. The client id and
   * Okta's callback are vars; the client secret and the signing key are Worker secrets
   * that Skylar sets (CLAUDE.md). */
  DEMO_IDP?: DurableObjectNamespace<DemoIdpRpc & Rpc.DurableObjectBranded>;
  DEMO_IDP_CLIENT_ID?: string;
  DEMO_IDP_REDIRECT_URI?: string;
  DEMO_IDP_CLIENT_SECRET?: string;
  DEMO_IDP_SIGNING_KEY?: string;
  /** W4 (src/wiki-grant-key.ts): tier 2 reads the Savory Air wiki only when WIKI_RETRIEVAL is
   * exactly "on". The URL and issuer name are vars; the signing key is the W4-A Worker
   * secret that Skylar sets (CLAUDE.md). */
  WIKI_RETRIEVAL?: string;
  WIKI_RETRIEVE_URL?: string;
  WIKI_GRANT_ISSUER?: string;
  WIKI_GRANT_SIGNING_KEY?: string;
}

/**
 * Whether tier 2 is open on the public hostname. Locally it always is. Opening it is its
 * own change, after the demo's limits and labels are in place.
 */
export const TIER2_PUBLIC = true;

/** The session API paths a public request may reach (anything else under /api/ is 404). */
const TIER2_ROUTES: readonly RegExp[] = [
  /^\/api\/sign-in$/,
  /^\/api\/auth\/start$/,
  /^\/api\/auth\/me$/,
  /^\/api\/requesters$/,
  /^\/api\/current$/,
  /^\/api\/log$/,
  /^\/api\/runs$/,
  /^\/api\/runs\/[0-9a-f]{16}$/,
  /^\/api\/runs\/[0-9a-f]{16}\/decision$/,
];
export const isTier2Route = (path: string) => TIER2_ROUTES.some((r) => r.test(path));

/** Set by this Worker on requests it forwards to a session; a visitor's own is dropped. */
export const VISITOR_HEADER = "X-Helpdesk-Visitor";

/** Cloudflare's always-pass test site key, used only on loopback hosts. */
export const TEST_SITEKEY = "1x00000000000000000000AA";
const SESSION_ID = /^[0-9a-f]{64}$/;

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const siteHosts = (env: Env): ReadonlySet<string> =>
  new Set(env.SITE_HOSTNAME ? [env.SITE_HOSTNAME] : []);

/** Test builds only: replaces the call to Siteverify (the real entry passes nothing). */
export interface RouteOptions {
  verifyTurnstile?: (token: unknown, remoteip: string) => Promise<boolean>;
  /** Test builds only: open tier 2 on the public hostname regardless of TIER2_PUBLIC. */
  tier2Public?: boolean;
}

/** `route`, with any unexpected error turned into a fixed 500 (never the error text). */
export async function safeRoute(
  request: Request,
  env: Env,
  makeClient: () => MessagesClient,
  options: RouteOptions = {},
): Promise<Response> {
  try {
    return await route(request, env, makeClient, options);
  } catch {
    return json(500, { error: "Internal error." });
  }
}

let issuer: DevIssuer | null = null;
/** The demo IdP's key, imported once per isolate (and again only if the secret changes). */
let signing: { secret: string; key: Promise<SigningKey> } | null = null;

async function demoIdp(
  request: Request,
  env: Env,
  checkTurnstile: (token: unknown, remoteip: string) => Promise<boolean>,
): Promise<Response> {
  const unavailable = () =>
    json(503, { error: "The demo sign-in is switched off right now. Please try again later." });
  const local = isLocal(request);
  const url = new URL(request.url);
  const {
    DEMO_IDP: ns,
    DEMO_IDP_CLIENT_ID: clientId,
    DEMO_IDP_REDIRECT_URI: redirectUri,
    DEMO_IDP_CLIENT_SECRET: clientSecret,
    DEMO_IDP_SIGNING_KEY: keySecret,
  } = env;
  if (!ns || !clientId || !redirectUri || !clientSecret || !keySecret) return unavailable();
  if (!local && !env.SITE_HOSTNAME) return unavailable();
  if (!env.VISITOR_SALT && !local) return unavailable();
  const siteKey = local ? TEST_SITEKEY : env.TURNSTILE_SITEKEY;
  if (!siteKey) return unavailable();
  // CF-Connecting-IP is set by Cloudflare; X-Forwarded-For can be forged, so it's never used.
  const ip = request.headers.get("CF-Connecting-IP") ?? (local ? "127.0.0.1" : "");
  if (!ip) return json(403, { error: "Request not from this page." });
  if (signing?.secret !== keySecret)
    signing = { secret: keySecret, key: loadSigningKey(keySecret) };
  let signingKey: SigningKey;
  try {
    signingKey = await signing.key;
  } catch {
    signing = null;
    return unavailable();
  }
  const state = ns.get(ns.idFromName(DEMO_IDP_NAME));
  const now = () => Math.floor(Date.now() / 1000);
  const visitor = await visitorKey(ip, env.VISITOR_SALT ?? "local");
  return handleDemoIdp(request, {
    config: {
      issuer: local
        ? `${url.origin}${DEMO_IDP_PATH}`
        : `https://${env.SITE_HOSTNAME}${DEMO_IDP_PATH}`,
      clientId,
      clientSecret,
      redirectUri,
      signingKey,
      turnstileSiteKey: siteKey,
    },
    issueCode: (hash, record) => state.issueCode(hash, record, now()),
    takeCode: (hash) => state.takeCode(hash, now()),
    allowSignIn: () => state.allowSignIn(visitor, now()),
    verifyTurnstile: (token) => checkTurnstile(token, ip),
    now,
  });
}

/** Where Okta sends the browser back; registered on the sign-in app (okta-terraform). */
export const CALLBACK_PATH = "/auth/callback";
/** The tier 3 page, where the callback lands with a fixed word in the query. */
const SIGN_IN_PAGE = "/signin/";

function backToPage(query: Record<string, string>): Response {
  return new Response(null, {
    status: 303,
    headers: {
      Location: `${SIGN_IN_PAGE}?${new URLSearchParams(query)}`,
      "Set-Cookie": clearStateCookie(),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

/**
 * GET /auth/callback?code=...&state=... (or &error=...). The `state` must equal the
 * HttpOnly cookie this browser got at the start, and names the session; that session
 * then checks it against its single-use pending sign-in. Okta's own error text is never
 * passed on: the page gets a fixed word.
 */
async function oktaCallback(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return json(405, { error: "Method not allowed." });
  if (!oktaSignInConfig(env)) return backToPage({ error: "off" });
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? "";
  const cookie = readStateCookie(request) ?? "";
  const match = STATE_PATTERN.exec(state);
  if (!match || !cookie || !timingSafeEqual(cookie, state)) return backToPage({ error: "state" });
  let id: DurableObjectId;
  try {
    id = env.SESSIONS.idFromString(match[1] as string);
  } catch {
    return backToPage({ error: "state" });
  }
  const result = await env.SESSIONS.get(id).finishOktaSignIn(
    state,
    url.searchParams.get("code"),
    url.searchParams.get("error"),
  );
  return result.ok ? backToPage({ signed_in: result.side }) : backToPage({ error: result.reason });
}

export async function route(
  request: Request,
  env: Env,
  makeClient: () => MessagesClient,
  options: RouteOptions = {},
): Promise<Response> {
  const checkTurnstile = (token: unknown, remoteip: string) =>
    options.verifyTurnstile
      ? options.verifyTurnstile(token, remoteip)
      : turnstile(env, isLocal(request), token, remoteip);
  const url = new URL(request.url);
  if (url.pathname === CALLBACK_PATH) {
    if (!hostOk(request, siteHosts(env))) return json(403, { error: "Bad Host header." });
    if (!(isLocal(request) || (options.tier2Public ?? TIER2_PUBLIC))) {
      return json(404, { error: "Not found." });
    }
    return oktaCallback(request, env);
  }
  if (url.pathname.startsWith(`${DEMO_IDP_PATH}/`)) {
    if (!hostOk(request, siteHosts(env))) return json(403, { error: "Bad Host header." });
    return demoIdp(request, env, checkTurnstile);
  }
  if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
  if (!hostOk(request, siteHosts(env))) return json(403, { error: "Bad Host header." });
  const local = isLocal(request);
  const tier2Open = local || (options.tier2Public ?? TIER2_PUBLIC);

  if (url.pathname === "/api/health" && request.method === "GET") {
    const chunks = bundledChunks();
    return json(200, {
      ok: true,
      runbooks: new Set(chunks.map((c) => c.runbook)).size,
      chunks: chunks.length,
      users: Directory.load().users.size,
    });
  }

  if (url.pathname === "/api/config" && request.method === "GET") {
    return json(200, {
      turnstileSiteKey: local ? TEST_SITEKEY : (env.TURNSTILE_SITEKEY ?? null),
      answersOn: env.MODEL_CALLS === "on",
      tiers: { ask: true, demo: tier2Open, signIn: tier2Open && oktaSignInConfig(env) !== null },
    });
  }

  if (url.pathname === "/api/ask") {
    if (request.method !== "POST") return json(405, { error: "Method not allowed." });
    if (!originOk(request)) return json(403, { error: "Request not from this page." });
    let data: Record<string, unknown>;
    try {
      data = await readJson(request);
    } catch (exc) {
      return json(400, { error: exc instanceof BadRequest ? exc.message : "Bad request." });
    }
    // CF-Connecting-IP is set by Cloudflare; X-Forwarded-For can be forged, so it's never used.
    const ip = request.headers.get("CF-Connecting-IP") ?? (local ? "127.0.0.1" : "");
    if (!ip) return json(403, { error: "Request not from this page." });
    // Without a salt the per-visitor limits can't count: refuse rather than run unlimited.
    if (!env.VISITOR_SALT && !local) {
      return json(503, { error: "Answers are switched off right now. Please try again later." });
    }
    const budget = env.BUDGET.get(env.BUDGET.idFromName(BUDGET_NAME));
    issuer ??= new DevIssuer();
    const reply = await handleAsk(data, {
      modelCallsOn: env.MODEL_CALLS === "on",
      visitor: await visitorKey(ip, env.VISITOR_SALT ?? "local"),
      remoteip: ip,
      verifyTurnstile: checkTurnstile,
      reserve: (visitor, worst) => budget.reserveAsk(visitor, worst),
      settle: (id, actual) => budget.settle(id, actual),
      answer: (question): Promise<AskResult> =>
        askRunbooks(question, {
          client: makeClient(),
          retriever: bundledAclRetriever(),
          issuer: issuer as DevIssuer,
        }),
    });
    return json(reply.status, reply.body);
  }

  // Tier 2 (the split-screen demo).
  if (!tier2Open) return json(404, { error: "Not found." });
  // CF-Connecting-IP is set by Cloudflare; X-Forwarded-For can be forged, so it's never used.
  const ip = request.headers.get("CF-Connecting-IP") ?? (local ? "127.0.0.1" : "");

  if (url.pathname === "/api/sessions") {
    if (request.method !== "POST") return json(405, { error: "Method not allowed." });
    if (!originOk(request)) return json(403, { error: "Request not from this page." });
    let data: Record<string, unknown>;
    try {
      data = await readJson(request);
    } catch (exc) {
      return json(400, { error: exc instanceof BadRequest ? exc.message : "Bad request." });
    }
    if (!ip) return json(403, { error: "Request not from this page." });
    let kind: IssuerKind;
    if (data.kind === undefined || data.kind === "dev") kind = "dev";
    else if (data.kind === "okta") kind = "okta";
    else return json(400, { error: "kind is dev or okta." });
    if (kind === "okta" && !oktaSignInConfig(env)) {
      return json(503, {
        error: "Okta sign-in is switched off right now. Please try again later.",
      });
    }
    const budget = env.BUDGET.get(env.BUDGET.idFromName(BUDGET_NAME));
    const reply = await handleNewSession(data, {
      modelCallsOn: env.MODEL_CALLS === "on",
      saltSet: Boolean(env.VISITOR_SALT) || local,
      visitor: await visitorKey(ip, env.VISITOR_SALT ?? "local"),
      remoteip: ip,
      verifyTurnstile: checkTurnstile,
      allowSession: (visitor) => budget.allowSession(visitor),
      create: async () => {
        const id = env.SESSIONS.newUniqueId();
        const token = randomHex(32);
        if (!(await env.SESSIONS.get(id).init(await tokenHash(token), kind))) return null;
        return { session: id.toString(), token };
      },
    });
    return json(reply.status, reply.body);
  }

  if (!isTier2Route(url.pathname)) return json(404, { error: "Not found." });
  const sessionId = request.headers.get(SESSION_HEADER) ?? "";
  if (!SESSION_ID.test(sessionId)) return json(403, { error: "Missing or unknown session." });
  let id: DurableObjectId;
  try {
    id = env.SESSIONS.idFromString(sessionId);
  } catch {
    return json(403, { error: "Missing or unknown session." });
  }
  if (!ip || (!env.VISITOR_SALT && !local)) {
    return json(503, { error: "The demo is switched off right now. Please try again later." });
  }
  // The session's limits count by visitor: pass the key, never the IP.
  const forwarded = new Request(request);
  forwarded.headers.delete(VISITOR_HEADER);
  forwarded.headers.set(VISITOR_HEADER, await visitorKey(ip, env.VISITOR_SALT ?? "local"));
  return env.SESSIONS.get(id).fetch(forwarded);
}

function turnstile(env: Env, local: boolean, token: unknown, remoteip: string): Promise<boolean> {
  const options: Parameters<typeof verifyTurnstile>[1] = {
    secret: env.TURNSTILE_SECRET ?? "",
    remoteip,
  };
  if (!local && env.SITE_HOSTNAME) options.expectedHostname = env.SITE_HOSTNAME;
  return verifyTurnstile(token, options);
}
