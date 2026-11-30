/**
 * W4-A (Skylar, 2026-11-29): the wiki-grant signing key, the helpdesk's second long-lived
 * key and its only exception to "one long-lived key" (CLAUDE.md).
 *
 * - A P-256 private JWK, `WIKI_GRANT_SIGNING_KEY`, a Worker secret Skylar generates
 *   (`wiki-grant:keygen`), keeps in 1Password and sets from stdin. Claude Code never
 *   generates, reads, sets or prints it. Tests generate their own keys.
 * - It signs exactly one kind of token: a demo-agent-governance grant for audience
 *   `savory-wiki`, scope `retrieve`, for the requester of one ticket, 60 seconds, once. The
 *   issuer built here offers no other resource or scope, so the key can't mint anything
 *   else. Subject tokens it mints never leave the exchange.
 * - It is not a dev issuer beside the real one: it never signs sign-ins, it is used only by
 *   dev sessions (a gate refuses it for an Okta requester), and the wiki trusts it only for
 *   `/api/retrieve` (its public half is the wiki's `RETRIEVE_ISSUER_KEY`).
 * - Off unless `WIKI_RETRIEVAL` is exactly "on" and the URL, issuer name and key are set.
 */
import {
  DevIssuer as GovernanceIssuer,
  type KeyPair,
} from "../../vendor/demo-agent-governance/src/identity.ts";
import {
  type FetchLike,
  governanceGrants,
  WIKI_AUDIENCE,
  WIKI_SCOPE,
  WikiSource,
} from "./wiki-source.ts";

/** The agent's client id in every wiki grant; the wiki's `RETRIEVE_AGENT_CLIENT_ID`. */
export const WIKI_AGENT_CLIENT_ID = "helpdesk-agent";
const SUBJECT = /^[a-z0-9][a-z0-9._-]{0,63}@example\.test$/;
const REF = /^[A-Za-z0-9_-]{1,64}$/;
const B64URL_32 = /^[A-Za-z0-9_-]{43}$/;

export interface WikiEnv {
  WIKI_RETRIEVAL?: string;
  WIKI_RETRIEVE_URL?: string;
  WIKI_GRANT_ISSUER?: string;
  WIKI_GRANT_SIGNING_KEY?: string;
}

type EcJwk = { kty: "EC"; crv: "P-256"; x: string; y: string; d: string };

function parsePrivate(secret: string): EcJwk {
  let v: unknown;
  try {
    v = JSON.parse(secret);
  } catch {
    throw new Error("the wiki-grant signing key is not a JSON JWK");
  }
  const j = v as Record<string, unknown>;
  if (!j || typeof j !== "object" || Array.isArray(j) || j.kty !== "EC" || j.crv !== "P-256") {
    throw new Error("the wiki-grant signing key is not a P-256 JWK");
  }
  for (const f of ["x", "y", "d"] as const) {
    if (typeof j[f] !== "string" || !B64URL_32.test(j[f] as string)) {
      throw new Error("the wiki-grant signing key is incomplete");
    }
  }
  return { kty: "EC", crv: "P-256", x: j.x as string, y: j.y as string, d: j.d as string };
}

/** The key pair from the secret: the private half can only sign, and isn't extractable. */
export async function loadWikiGrantKey(secret: string): Promise<KeyPair> {
  const { x, y, d } = parsePrivate(secret);
  const alg = { name: "ECDSA", namedCurve: "P-256" };
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x, y, d },
    alg,
    false,
    ["sign"],
  );
  const publicKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x, y },
    alg,
    true,
    ["verify"],
  );
  return { privateKey, publicKey };
}

/** The public half, as the wiki's `RETRIEVE_ISSUER_KEY` takes it. */
export function publicJwkOf(secret: string): string {
  const { x, y } = parsePrivate(secret);
  return JSON.stringify({ kty: "EC", crv: "P-256", x, y });
}

/** A new private JWK, for `wiki-grant:keygen` (Skylar only). */
export async function generateWikiGrantJwk(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as KeyPair;
  const j = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as unknown as Record<
    string,
    string
  >;
  return JSON.stringify({ kty: j.kty, crv: j.crv, x: j.x, y: j.y, d: j.d });
}

/** The issuer for wiki grants: one resource, one scope, keys from the secret. */
export async function wikiGrantIssuer(
  secret: string,
  issuerName: string,
  now: () => number,
): Promise<GovernanceIssuer> {
  return new GovernanceIssuer({
    config: {
      issuer: issuerName,
      agentAudience: "savory-air-helpdesk",
      agentClientId: WIKI_AGENT_CLIENT_ID,
      resources: { [WIKI_AUDIENCE]: [WIKI_SCOPE] },
      subjectPattern: SUBJECT,
      refPattern: REF,
    },
    now,
    keys: await loadWikiGrantKey(secret),
  });
}

/**
 * The wiki source for this Worker, or null when the flag is off. With the flag on, a
 * missing or broken setting throws: the session doesn't open, rather than quietly answering
 * from the local runbooks while the demo claims the wiki.
 */
export async function wikiSourceFromEnv(
  env: WikiEnv,
  fetcher: FetchLike,
  now: () => number = () => Math.floor(Date.now() / 1000),
): Promise<WikiSource | null> {
  if (env.WIKI_RETRIEVAL !== "on") return null;
  const { WIKI_RETRIEVE_URL: url, WIKI_GRANT_ISSUER: name, WIKI_GRANT_SIGNING_KEY: key } = env;
  if (!url || !name || !key) throw new Error("wiki retrieval is on but not configured");
  const issuer = await wikiGrantIssuer(key, name, now);
  return new WikiSource({ url, grant: governanceGrants(issuer), fetch: fetcher });
}
