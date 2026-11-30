/**
 * W4: the Savory Air wiki as a retrieval source (`gayrobot/savory-wiki`, `POST
 * /api/retrieve`). The wiki decides what the requester may read, from its own membership
 * table at the moment of the call (groups pushed by Okta over SCIM), so a move in Okta
 * changes what this source returns without anything here knowing about groups.
 *
 * - **Who asks.** For every search, `grant` returns a fresh delegated token from
 *   `demo-agent-governance` (the pinned submodule): the agent as actor, the requester as
 *   subject, audience `savory-wiki`, scope `retrieve`, this ticket as the ref, 60 seconds,
 *   single use. `governanceGrants` builds that from a governance issuer. The token goes
 *   only into this request's Authorization header: never to the model, a log, an error or
 *   a tool result.
 * - **What comes back is data.** Results are checked field by field (strings, bounded,
 *   slug-shaped ids, at most k) and mapped to plain `RunbookHit`s. Anything else in the
 *   answer is dropped; an answer that doesn't fit the shape is refused whole. Page text is
 *   untrusted: the corpus carries planted instructions on purpose, and the prompt's rule
 *   that tool results are data covers it.
 * - **Fail closed.** No grant, a refused call, a non-200, a redirect, an oversized or
 *   malformed answer: a `ToolError` with a fixed message, and no results.
 *
 * Off by default: a gate or session uses it only when given `source`. The Worker builds it
 * from `wiki-grant-key.ts` (decision W4-A) only while `WIKI_RETRIEVAL` is exactly "on".
 */
import type { DevIssuer as GovernanceIssuer } from "../../vendor/demo-agent-governance/src/identity.ts";
import {
  type RetrievalRequest,
  type RetrievalSource,
  type RunbookHit,
  ToolError,
} from "./tools.ts";

export const WIKI_AUDIENCE = "savory-wiki";
export const WIKI_SCOPE = "retrieve";
export const WIKI_FORMAT = "savory-wiki.retrieve.v1";
const MAX_RESPONSE_BYTES = 64 * 1024;
/** The wiki refuses longer questions; the tool schema caps them at 300 already. */
const MAX_QUERY_CHARS = 500;
/** How long a search may wait for the wiki before the ticket moves on without it. */
export const WIKI_TIMEOUT_MS = 10_000;
const MAX_FIELD = { id: 128, space: 64, page: 64, title: 200, section: 200, text: 8000 } as const;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TICKET = /^[A-Za-z0-9_-]{1,64}$/;

/** A fresh per-call token for this requester and ticket, labelled with the kind of issuer
 * that signs it. The label travels with the function, so a source can't claim another. */
export type WikiGrant = ((requester: string, ticketId: string) => Promise<string>) & {
  readonly issuerKind: "dev" | "okta";
};

export function wikiGrant(
  issuerKind: "dev" | "okta",
  grant: (requester: string, ticketId: string) => Promise<string>,
): WikiGrant {
  return Object.freeze(Object.assign((r: string, t: string) => grant(r, t), { issuerKind }));
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface WikiSourceOptions {
  /** The wiki's retrieve endpoint, e.g. https://wiki.damiano.dev/api/retrieve. */
  url: string;
  grant: WikiGrant;
  fetch: FetchLike;
  timeoutMs?: number;
}

/**
 * Grants from a demo-agent-governance dev issuer: sign the requester in, exchange for one
 * call. The dev issuer vouches for whatever `requester` the harness passes (the gate's
 * verified principal), so it is `issuerKind: "dev"` only, and a session refuses it unless
 * the session itself is dev. Exchanging the session's own subject token instead waits on
 * the governance switch-over and Skylar's decision on the live issuer (savory-wiki W4-A).
 */
export function governanceGrants(issuer: GovernanceIssuer): WikiGrant {
  return wikiGrant("dev", async (requester, ticketId) =>
    (await issuer.signIn(requester)).grant(WIKI_AUDIENCE, WIKI_SCOPE, ticketId),
  );
}

/** Rejects when `signal` aborts, so a hanging step can't outlive the timeout. */
function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    work.then(resolve, reject);
  });
}

/** The body as text, or null past the byte cap (reads no further than the cap). */
async function cappedText(res: Response): Promise<string | null> {
  const declared = Number(res.headers.get("Content-Length") ?? "0");
  if (!Number.isFinite(declared) || declared > MAX_RESPONSE_BYTES) return null;
  if (!res.body) return "";
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(all);
}

const UNAVAILABLE = "Wiki search is unavailable right now. Escalate if the answer is needed.";
const NO_ACCESS =
  "The wiki has no access for this requester (no wiki account, or it is deactivated).";

function hitFrom(value: unknown): RunbookHit {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error();
  const r = value as Record<string, unknown>;
  for (const [field, max] of Object.entries(MAX_FIELD)) {
    const v = r[field];
    if (typeof v !== "string" || v.length > max) throw new Error();
  }
  const space = r.space as string;
  const page = r.page as string;
  if (!SLUG.test(space) || !SLUG.test(page)) throw new Error();
  // Only these four fields reach the tool result.
  return {
    runbook: `wiki:${space}/${page}`,
    title: r.title as string,
    section: r.section as string,
    text: r.text as string,
  };
}

export class WikiSource implements RetrievalSource {
  readonly name = "savory-wiki";
  readonly issuerKind: "dev" | "okta";
  private readonly url: string;
  private readonly grant: WikiGrant;
  private readonly fetcher: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: WikiSourceOptions) {
    const url = new URL(options.url);
    if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
      throw new Error("the wiki is reached over https only");
    }
    this.url = url.href;
    this.grant = options.grant;
    if (options.grant.issuerKind !== "dev" && options.grant.issuerKind !== "okta") {
      throw new Error("a wiki grant must say which kind of issuer signs it");
    }
    this.issuerKind = options.grant.issuerKind;
    this.fetcher = options.fetch;
    this.timeoutMs = options.timeoutMs ?? WIKI_TIMEOUT_MS;
  }

  async search({ query, k, requester, ticketId }: RetrievalRequest): Promise<RunbookHit[]> {
    if (!TICKET.test(ticketId) || query.length > MAX_QUERY_CHARS) throw new ToolError(UNAVAILABLE);
    const signal = AbortSignal.timeout(this.timeoutMs);
    let token: string;
    try {
      token = await until(this.grant(requester, ticketId), signal);
    } catch {
      throw new ToolError(UNAVAILABLE);
    }
    let res: Response;
    try {
      res = await this.fetcher(this.url, {
        method: "POST",
        // Workers refuse "error"; "manual" returns a 3xx, which the 200 check refuses.
        redirect: "manual",
        signal,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ ref: ticketId, query, k }),
      });
    } catch {
      throw new ToolError(UNAVAILABLE);
    }
    if (res.status === 403) throw new ToolError(NO_ACCESS);
    if (res.status !== 200) throw new ToolError(UNAVAILABLE);
    let body: unknown;
    try {
      // The timeout covers reading the body too: the signal aborts the stream.
      const text = await cappedText(res);
      if (text === null) throw new Error();
      body = JSON.parse(text);
    } catch {
      throw new ToolError(UNAVAILABLE);
    }
    const b = body as { format?: unknown; results?: unknown };
    if (
      typeof body !== "object" ||
      body === null ||
      b.format !== WIKI_FORMAT ||
      !Array.isArray(b.results) ||
      b.results.length > k
    ) {
      throw new ToolError(UNAVAILABLE);
    }
    try {
      return b.results.map(hitFrom);
    } catch {
      throw new ToolError(UNAVAILABLE);
    }
  }
}
