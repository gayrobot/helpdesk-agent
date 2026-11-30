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
 * Off by default: a gate or session uses it only when given `source`. Wiring it into the
 * deployed Worker waits on Skylar's decision about which issuer signs wiki grants live.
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
const MAX_FIELD = { id: 128, space: 64, page: 64, title: 200, section: 200, text: 8000 } as const;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TICKET = /^[A-Za-z0-9_-]{1,64}$/;

/** A fresh per-call token for this requester and ticket. */
export type WikiGrant = (requester: string, ticketId: string) => Promise<string>;

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface WikiSourceOptions {
  /** The wiki's retrieve endpoint, e.g. https://wiki.damiano.dev/api/retrieve. */
  url: string;
  grant: WikiGrant;
  fetch: FetchLike;
}

/** Grants from a demo-agent-governance issuer: sign the requester in, exchange for one call. */
export function governanceGrants(issuer: GovernanceIssuer): WikiGrant {
  return async (requester, ticketId) =>
    (await issuer.signIn(requester)).grant(WIKI_AUDIENCE, WIKI_SCOPE, ticketId);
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
  private readonly url: string;
  private readonly grant: WikiGrant;
  private readonly fetcher: FetchLike;

  constructor(options: WikiSourceOptions) {
    const url = new URL(options.url);
    if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
      throw new Error("the wiki is reached over https only");
    }
    this.url = url.href;
    this.grant = options.grant;
    this.fetcher = options.fetch;
  }

  async search({ query, k, requester, ticketId }: RetrievalRequest): Promise<RunbookHit[]> {
    if (!TICKET.test(ticketId)) throw new ToolError(UNAVAILABLE);
    let token: string;
    try {
      token = await this.grant(requester, ticketId);
    } catch {
      throw new ToolError(UNAVAILABLE);
    }
    let res: Response;
    try {
      res = await this.fetcher(this.url, {
        method: "POST",
        redirect: "error",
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
      const text = await res.text();
      if (text.length > MAX_RESPONSE_BYTES) throw new Error();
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
