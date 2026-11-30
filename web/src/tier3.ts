/**
 * Tier 3 of the public site: one session signed in through Okta (src/okta-sign-in.ts).
 * The session's issuer is Okta from creation (identity phase I5): no dev issuer is ever
 * built here, and no simulated sign-in is accepted.
 *
 * Flow, per side:
 * 1. `POST /api/auth/start {side, email}`: the session keeps a pending sign-in (single
 *    use, 10 minutes) under the hash of a fresh `state`, sets that `state` as an HttpOnly
 *    cookie for the browser, and returns Okta's authorize URL and an opaque handle for the
 *    page to keep.
 * 2. Okta sends the browser to `/auth/callback`; the Worker checks the cookie matches the
 *    `state` and calls `finish` on the session named in it.
 * 3. `finish` takes the pending sign-in, redeems the code, verifies the token and checks
 *    the person. Only then does the page's handle start to identify that side.
 *
 * The handle is the page's credential for that side (`X-Helpdesk-Identity`), valid until
 * the Okta token expires. Tokens stay in this object's memory: after a restart every side
 * signs in again, as in tier 2.
 *
 * Running tickets in an Okta session needs the agent's token exchange with Okta, which is
 * the next change; until then `/api/runs` answers 501.
 */
import { hostOk, json, originOk, readJson, tokenOk } from "./api.ts";
import { IDENTITY_HEADER, type Side } from "./demo.ts";
import type { Directory } from "./directory.ts";
import type { KeySet } from "./identity.ts";
import { type OktaExchangeConfig, probeExchange } from "./okta-exchange.ts";
import {
  beginSignIn,
  finishSignIn,
  OKTA_PERSONAS,
  type OktaSignInConfig,
  oktaPersonas,
  type PendingSignIn,
  type Role,
  rightSideRole,
  SignInRefused,
  sha256,
} from "./okta-sign-in.ts";
import { BadRequest } from "./session.ts";

/** The browser's half of the `state` check, set at the start and read at the callback. */
export const STATE_COOKIE = "__Host-helpdesk-okta-state";

export interface Tier3Store {
  putPending(stateHash: string, pending: PendingSignIn): Promise<void>;
  /** Get and delete in one step: a `state` is good once. */
  takePending(stateHash: string): Promise<PendingSignIn | null>;
  appendSignInLog(record: Record<string, unknown>): Promise<void>;
  readSignInLog(): Promise<Record<string, unknown>[]>;
}

interface SideIdentity {
  side: Side;
  email: string;
  role: Role;
  jti: string;
  exp: number;
  /** Okta's access token: only ever sent to Okta for the agent's token exchange, never shown. */
  readonly token: string;
}

const SIDES: ReadonlySet<string> = new Set(["requester", "helpdesk"]);
const error = (status: number, message: string) => json(status, { error: message });
const MAX_PENDING_PER_SESSION = 20;

export interface Tier3Deps {
  config: OktaSignInConfig;
  store: Tier3Store;
  directory: Directory;
  keys: KeySet;
  fetch: typeof fetch;
  now?: () => number;
  /** The agent's token exchange (docs/okta-5b-plan.md, 5b.1): off (null) until Skylar sets
   * the agent app's secret. When on, each sign-in is followed by one probe exchange. */
  exchange?: OktaExchangeConfig | null;
}

export class OktaSession {
  private readonly deps: Required<Tier3Deps>;
  /** By SHA-256 of the page's handle. */
  private readonly identities = new Map<string, SideIdentity>();
  private started = 0;

  constructor(deps: Tier3Deps) {
    this.deps = { now: () => Math.floor(Date.now() / 1000), exchange: null, ...deps };
  }

  async start(sessionId: string, side: unknown, email: unknown) {
    if (typeof side !== "string" || !SIDES.has(side)) {
      throw new BadRequest("side is requester or helpdesk.");
    }
    const offered = oktaPersonas(this.deps.directory)[side as Side];
    const persona = offered.find((p) => p.email === email);
    if (!persona) {
      throw new BadRequest(
        side === "helpdesk"
          ? "Pick Casey or Morgan: the right side takes it-support only."
          : "Pick a persona from the list.",
      );
    }
    if (++this.started > MAX_PENDING_PER_SESSION) {
      throw new BadRequest("This session has started too many sign-ins. Start a new session.");
    }
    const begun = await beginSignIn(
      this.deps.config,
      sessionId,
      side as Side,
      persona.email,
      this.deps.now(),
    );
    await this.deps.store.putPending(await sha256(begun.state), begun.pending);
    await this.deps.store.appendSignInLog({
      ts: new Date().toISOString(),
      event: "okta_sign_in_started",
      side,
      persona: persona.email,
      method: persona.method,
    });
    return begun;
  }

  /**
   * Okta's callback, after the Worker matched the cookie to `state`. Returns the side
   * signed in, or a fixed refusal word. Every outcome is logged (never a token).
   */
  async finish(
    state: string,
    code: unknown,
    oktaError: unknown,
  ): Promise<{ ok: true; side: Side } | { ok: false; reason: string }> {
    const now = this.deps.now();
    const pending = await this.deps.store.takePending(await sha256(state));
    const refuse = async (reason: string, extra: Record<string, unknown> = {}) => {
      await this.deps.store.appendSignInLog({
        ts: new Date().toISOString(),
        event: "okta_sign_in_refused",
        reason,
        ...(pending ? { side: pending.side, persona: pending.email } : {}),
        ...extra,
      });
      return { ok: false as const, reason };
    };
    if (!pending || pending.exp <= now) return refuse("expired");
    if (oktaError !== null && oktaError !== undefined) return refuse("okta_refused");
    let verified: Awaited<ReturnType<typeof finishSignIn>>;
    try {
      verified = await finishSignIn(this.deps.config, pending, code, {
        fetch: this.deps.fetch,
        keys: this.deps.keys,
        now: this.deps.now,
      });
    } catch (exc) {
      if (exc instanceof SignInRefused) return refuse(exc.code, exc.detail);
      return refuse("token_failed");
    }
    let role: Role = "requester";
    if (pending.side === "helpdesk") {
      // Checked again at the callback, against the method the sign-in actually used.
      const right = rightSideRole(this.deps.directory, verified.email, pending.method);
      if (!right) return refuse("not_helpdesk", { jti: verified.jti });
      role = right;
    }
    for (const [hash, held] of this.identities) {
      if (held.side === pending.side || held.exp <= now) this.identities.delete(hash);
    }
    this.identities.set(pending.handleHash, {
      side: pending.side,
      email: verified.email,
      role,
      jti: verified.jti,
      exp: verified.exp,
      token: verified.token,
    });
    await this.deps.store.appendSignInLog({
      ts: new Date().toISOString(),
      event: "okta_sign_in",
      side: pending.side,
      persona: verified.email,
      method: pending.method,
      role,
      jti: verified.jti,
      exp: verified.exp,
      id_token_idp: verified.evidence.idp,
      id_token_amr: verified.evidence.amr,
    });
    if (this.deps.exchange) {
      // 5b.1: one exchange, logged by shape only. Its outcome never affects the sign-in.
      const probe = await probeExchange(this.deps.exchange, verified.token, {
        fetch: this.deps.fetch,
        keys: this.deps.keys,
        now: this.deps.now,
      });
      await this.deps.store.appendSignInLog({
        ts: new Date().toISOString(),
        side: pending.side,
        persona: verified.email,
        ...probe,
      });
    }
    return { ok: true, side: pending.side };
  }

  /** The session's sign-in log: starts, sign-ins and refusals (never a token). */
  logFor(): Promise<Record<string, unknown>[]> {
    return this.deps.store.readSignInLog();
  }

  /** The side signed in with this handle, or null (unknown, expired, or replaced). */
  async identify(handle: string | null): Promise<Omit<SideIdentity, "token"> | null> {
    if (!handle || handle.length > 128) return null;
    const held = this.identities.get(await sha256(handle));
    if (!held || held.exp <= this.deps.now()) return null;
    const { token: _token, ...who } = held;
    return who;
  }
}

/** Handle one tier 3 request for a session whose session-token hash is `expectedHash`. */
export async function handleTier3Api(
  request: Request,
  sessionId: string,
  okta: OktaSession,
  expectedHash: string,
  directory: Directory,
  options: { extraHosts?: ReadonlySet<string> } = {},
): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (!hostOk(request, options.extraHosts)) return error(403, "Bad Host header.");
  if (request.method === "POST" && !originOk(request)) {
    return error(403, "Request not from this page.");
  }
  if (!(await tokenOk(request, expectedHash))) return error(403, "Missing or wrong token.");
  if (request.method !== "GET" && request.method !== "POST") {
    return error(405, "Method not allowed.");
  }

  if (request.method === "GET" && path === "/api/requesters") {
    return json(200, { ...oktaPersonas(directory), issuer: "okta" });
  }

  if (request.method === "POST" && path === "/api/auth/start") {
    let begun: Awaited<ReturnType<OktaSession["start"]>>;
    try {
      const data = await readJson(request);
      begun = await okta.start(sessionId, data.side, data.email);
    } catch (exc) {
      return error(400, exc instanceof BadRequest ? exc.message : "Bad request.");
    }
    const response = json(200, {
      authorize_url: begun.url,
      handle: begun.handle,
      method: OKTA_PERSONAS[begun.pending.email]?.method,
    });
    response.headers.append("Set-Cookie", stateCookie(begun.state));
    return response;
  }

  // Everything else needs a side's Okta sign-in.
  const who = await okta.identify(request.headers.get(IDENTITY_HEADER));
  if (!who) return error(401, "Sign in again through Okta.");

  if (request.method === "GET" && path === "/api/auth/me") {
    return json(200, {
      side: who.side,
      email: who.email,
      name: OKTA_PERSONAS[who.email]?.name ?? null,
      role: who.role,
      issuer: "okta",
      jti: who.jti,
      expires_at: who.exp,
    });
  }
  if (request.method === "GET" && path === "/api/log") {
    if (who.side !== "helpdesk") return error(403, "Only the right side sees the log.");
    return json(200, { sign_ins: await okta.logFor() });
  }
  if (request.method === "GET" && path === "/api/current") return json(200, { run_id: null });
  if (path === "/api/runs" || path.startsWith("/api/runs/")) {
    return error(
      501,
      "Tickets after an Okta sign-in need the agent's token exchange with Okta. That's the next step; the simulated demo runs tickets today.",
    );
  }
  return error(404, "Not found.");
}

// `__Host-` needs Secure, Path=/ and no Domain. Browsers accept Secure on loopback http.
// Lax, so the cookie comes back on Okta's top-level redirect to the callback.
export function stateCookie(state: string): string {
  return `${STATE_COOKIE}=${state}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax`;
}

export function clearStateCookie(): string {
  return `${STATE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

/** The `state` cookie's value from a request, or null. */
export function readStateCookie(request: Request): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === STATE_COOKIE) return rest.join("=") || null;
  }
  return null;
}
