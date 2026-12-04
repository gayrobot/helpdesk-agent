/**
 * Okta's On-Behalf-Of token exchange for the helpdesk agent (docs/okta-5b-plan.md, 5b.1).
 *
 * - `exchangeForAgent`: `POST <issuer>/v1/token` with the token-exchange grant. It sends the
 *   signed-in person's Okta access token as `subject_token`, one scope and the API's
 *   audience, and authenticates as the agent app (`Savory Air Helpdesk Agent`) with its
 *   client secret over HTTP Basic. It returns the grant, or throws `ExchangeRefused` with
 *   Okta's HTTP status and OAuth error code (never Okta's description text).
 * - `probeExchange`: 5b.1's probe. After a sign-in it exchanges once for `runbooks:read`
 *   and reports only the grant's shape: claim names, `cid`, `scp`, `act.sub`, lifetime,
 *   `jti`, and what `OktaGrantVerifier` makes of it. That answers the plan's open
 *   questions: does the exchange work here, does Okta's grant carry `act`, can a tool scope
 *   be asked for, and how long do grants live? The grant itself is dropped, never stored,
 *   logged or used.
 *
 * Nothing here signs anyone in or acts on anything. The agent's secret goes only to Okta's
 * token endpoint, derived from the checked issuer URL.
 */
import { EMAIL_PATTERN } from "./governance.ts";
import {
  type KeySet,
  parseClaims,
  ReplayCache,
  TokenError,
  verifyJwsWithKeySet,
} from "./identity.ts";
import { OktaGrantVerifier, oktaIssuer } from "./okta.ts";

export const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
export const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
/** The probe's scope: a read, so a grant that leaked could only read synthetic runbooks. */
export const PROBE_SCOPE = "runbooks:read";

const OKTA_ID = /^[A-Za-z0-9]{8,64}$/;
const OAUTH_ERROR = /^[a-z_]{1,64}$/;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_GRANT_BYTES = 8192;
/** The verifier's lifetime cap in the probe: wide, so the probe reports the real lifetime. */
const PROBE_MAX_LIFETIME = 86_400;

export interface OktaExchangeConfig {
  issuer: string;
  audience: string;
  /** The agent app's Okta client id (okta-terraform output `agent_client_id`). */
  agentClientId: string;
  /** The agent app's client secret: a Worker secret only Skylar sets. */
  agentClientSecret: string;
}

export interface OktaExchangeEnv {
  OKTA_ISSUER?: string;
  OKTA_AUDIENCE?: string;
  OKTA_AGENT_CLIENT_ID?: string;
  /** Set only by Skylar (`wrangler secret put`); never logged, never sent anywhere but Okta. */
  OKTA_AGENT_CLIENT_SECRET?: string;
}

/** The exchange's configuration, or null (off) unless every piece is set and well formed. */
export function oktaExchangeConfig(env: OktaExchangeEnv): OktaExchangeConfig | null {
  const {
    OKTA_ISSUER: issuer,
    OKTA_AUDIENCE: audience,
    OKTA_AGENT_CLIENT_ID: agentClientId,
    OKTA_AGENT_CLIENT_SECRET: agentClientSecret,
  } = env;
  if (!issuer || !audience || !agentClientId || !agentClientSecret) return null;
  try {
    oktaIssuer(issuer);
  } catch {
    return null;
  }
  if (!OKTA_ID.test(agentClientId)) return null;
  return { issuer, audience, agentClientId, agentClientSecret };
}

export class ExchangeRefused extends Error {
  /** Fixed words and numbers only, for the log. */
  readonly detail: Record<string, string | number>;
  constructor(detail: Record<string, string | number>) {
    super("token exchange refused");
    this.detail = detail;
  }
}

/** RFC 6749 §2.3.1: each part form-encoded before base64. */
function basicAuth(id: string, secret: string): string {
  const enc = (s: string) => encodeURIComponent(s).replace(/%20/g, "+");
  return `Basic ${btoa(`${enc(id)}:${enc(secret)}`)}`;
}

/** Exchange the person's Okta access token for a grant to the agent with one scope. */
export async function exchangeForAgent(
  config: OktaExchangeConfig,
  subjectToken: string,
  scope: string,
  fetcher: typeof fetch,
): Promise<string> {
  let res: Response;
  try {
    res = await fetcher(`${oktaIssuer(config.issuer)}/v1/token`, {
      method: "POST",
      // Workers refuse "error"; "manual" returns a 3xx, which !res.ok refuses.
      redirect: "manual",
      headers: {
        authorization: basicAuth(config.agentClientId, config.agentClientSecret),
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: TOKEN_EXCHANGE_GRANT,
        subject_token: subjectToken,
        subject_token_type: ACCESS_TOKEN_TYPE,
        scope,
        audience: config.audience,
      }).toString(),
    });
  } catch (exc) {
    // The fetch itself threw (#56 was this): name the error if it's a plain identifier.
    const name = exc instanceof Error && /^[A-Za-z]{1,40}$/.test(exc.name) ? exc.name : "Error";
    throw new ExchangeRefused({ problem: "fetch_failed", error_name: name });
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    const detail: Record<string, string | number> = { okta_status: res.status };
    try {
      const error = (JSON.parse(text) as { error?: unknown } | null)?.error;
      if (typeof error === "string" && OAUTH_ERROR.test(error)) detail.okta_error = error;
    } catch {
      // Not JSON: the status alone.
    }
    throw new ExchangeRefused(detail);
  }
  let token: unknown;
  try {
    if (text.length > MAX_RESPONSE_BYTES) throw new Error();
    token = (JSON.parse(text) as { access_token?: unknown } | null)?.access_token;
  } catch {
    throw new ExchangeRefused({ okta_status: res.status, problem: "unreadable_reply" });
  }
  if (typeof token !== "string" || !token || token.length > MAX_GRANT_BYTES) {
    throw new ExchangeRefused({ okta_status: res.status, problem: "no_access_token" });
  }
  return token;
}

/** A short printable form of a claim value for the log: ids, scope names, numbers. */
function plain(value: unknown): string | number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^[A-Za-z0-9_.:@/-]{1,128}$/.test(value)) return value;
  return undefined;
}

/**
 * 5b.1: one exchange for `PROBE_SCOPE`, reported as a log record of the grant's shape.
 * Never throws; a failure is a record too.
 */
export async function probeExchange(
  config: OktaExchangeConfig,
  subjectToken: string,
  deps: { fetch: typeof fetch; keys: KeySet; now: () => number },
): Promise<Record<string, unknown>> {
  const record: Record<string, unknown> = { event: "okta_exchange_probe", scope: PROBE_SCOPE };
  let grant: string;
  try {
    grant = await exchangeForAgent(config, subjectToken, PROBE_SCOPE, deps.fetch);
  } catch (exc) {
    return { ...record, result: "refused", ...(exc instanceof ExchangeRefused ? exc.detail : {}) };
  }
  record.result = "granted";
  let claims: Record<string, unknown>;
  try {
    claims = parseClaims((await verifyJwsWithKeySet(grant, deps.keys, "RS256")).payload);
  } catch {
    return { ...record, signature: "refused" };
  }
  record.signature = "ok";
  record.claims = Object.keys(claims).sort().join(",");
  record.iss_matches = claims.iss === config.issuer;
  record.aud_matches = claims.aud === config.audience;
  record.sub_is_email = typeof claims.sub === "string" && EMAIL_PATTERN.test(claims.sub);
  record.cid = plain(claims.cid) ?? null;
  record.cid_is_agent = claims.cid === config.agentClientId;
  record.scp = Array.isArray(claims.scp) ? claims.scp.map((s) => plain(s) ?? "?").join(" ") : null;
  const act = claims.act;
  record.act_sub =
    act && typeof act === "object" && !Array.isArray(act)
      ? (plain((act as Record<string, unknown>).sub) ?? "?")
      : null;
  if (typeof claims.exp === "number" && typeof claims.iat === "number") {
    record.lifetime_seconds = claims.exp - claims.iat;
  }
  record.jti = plain(claims.jti) ?? null;
  // What the resource side would make of it, with a lifetime cap wide enough to report.
  const verifier = new OktaGrantVerifier({
    issuer: config.issuer,
    audience: config.audience,
    agentClientId: config.agentClientId,
    keys: deps.keys,
    replay: new ReplayCache(),
    maxLifetimeSeconds: PROBE_MAX_LIFETIME,
    now: deps.now,
  });
  try {
    await verifier.verify(grant, PROBE_SCOPE, "probe");
    record.verifier = "ok";
  } catch (exc) {
    record.verifier = exc instanceof TokenError ? exc.message : "error";
  }
  return record;
}
