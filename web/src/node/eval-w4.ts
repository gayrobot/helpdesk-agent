/**
 * `npm run eval:w4 -- [--reps N] [--cap-usd X] [--case ID]... [--dry-run]`
 *
 * The W4 live run (savory-wiki docs/w4-runbook.md, part 3). Skylar runs it, only through
 * `op run --env-file=.env.w4.tpl -- npm --prefix web run eval:w4`. Claude Code never does: it
 * calls the paid API and signs wiki grants with the W4-A key.
 *
 * From the environment (op run): ANTHROPIC_API_KEY (read by the SDK only),
 * WIKI_GRANT_SIGNING_KEY (the W4-A key), WIKI_READONLY_TOKEN (the wiki's read-only key, for
 * the mover flip's timing). None is printed, logged or written to the results.
 *
 * The run: every "before" case N times, then it asks Skylar to move Jamie in Okta and press
 * Enter once `tofu apply` finishes. It polls the wiki's audit, from the moment it asked, for
 * Jamie's membership events (reported, not asserted), then runs every "after" case N times. Results go to
 * evals/results/w4-<UTC time>.json.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { MessagesClient } from "../client.ts";
import { DEMO_MODEL_OPTIONS } from "../demo.ts";
import { CASES, JAMIE, type MembershipTimes, runW4 } from "../w4-live.ts";
import { wikiSourceFromEnv } from "../wiki-grant-key.ts";
import type { FetchLike } from "../wiki-source.ts";

const REPO = new URL("../../../", import.meta.url);
export const WIKI = "https://wiki.damiano.dev";
export const GRANT_ISSUER = "https://hddemo.damiano.dev/wiki-grants";
const SKEW_MS = 120_000;

export interface EvalW4Deps {
  clientFactory?: () => MessagesClient | Promise<MessagesClient>;
  env?: Record<string, string | undefined>;
  fetch?: FetchLike;
  waitForEnter?: (prompt: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  out?: { write(text: string): unknown };
  root?: URL;
  /** How long to poll the wiki for Jamie's membership events. */
  pollMs?: number;
}

const realClient = async () => (await import("./anthropic.ts")).makeClient();

function stamp(d: Date): string {
  return d
    .toISOString()
    .replace(/:/g, "")
    .replace(/\.\d+Z$/, "Z");
}

async function enter(prompt: string): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  await rl.question(prompt);
  rl.close();
}

type AuditEvent = {
  at: number;
  event: string | null;
  targetId: string | null;
  groupId: string | null;
};

/** Jamie's Support removal and Warehouse addition after `since`, from the wiki's audit. */
async function pollMembership(
  wiki: string,
  token: string,
  fetcher: FetchLike,
  since: Date,
  pollMs: number,
  sleep: (ms: number) => Promise<void>,
  now: () => Date,
): Promise<MembershipTimes> {
  const get = async (path: string) => {
    const res = await fetcher(`${wiki}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
    });
    if (!res.ok) throw new Error(`the wiki's read-only API answered ${res.status}`);
    return res.json() as Promise<Record<string, unknown>>;
  };
  const users = (await get("/api/readonly/users")) as {
    users: { id: string; userName: string }[];
    groups: { id: string; displayName: string }[];
  };
  const jamie = users.users.find((u) => u.userName === JAMIE)?.id;
  const support = users.groups.find((g) => g.displayName === "Support")?.id;
  const warehouse = users.groups.find((g) => g.displayName === "Warehouse")?.id;
  const out: MembershipTimes = { removedAt: null, addedAt: null };
  if (!jamie) return out;
  const deadline = now().getTime() + pollMs;
  let after = 0;
  while (now().getTime() <= deadline) {
    // Two minutes of slack for this Mac's clock against the wiki's: only Jamie's Support
    // removal and Warehouse addition are matched, so the slack can't pick up anything else.
    const page = (await get(
      `/api/readonly/audit?since=${since.getTime() - SKEW_MS}&after=${after}`,
    )) as {
      events: (AuditEvent & { id: number })[];
    };
    for (const e of page.events) {
      after = Math.max(after, e.id);
      if (e.targetId !== jamie) continue;
      const at = new Date(e.at).toISOString();
      if (e.event === "membership.removed" && e.groupId === support) out.removedAt ??= at;
      if (e.event === "membership.added" && e.groupId === warehouse) out.addedAt ??= at;
    }
    if (out.removedAt && out.addedAt) return out;
    await sleep(3000);
  }
  return out;
}

export async function main(argv: string[], deps: EvalW4Deps = {}): Promise<number> {
  const out = deps.out ?? process.stdout;
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const root = deps.root ?? REPO;
  const at = (p: string) => (isAbsolute(p) ? p : fileURLToPath(new URL(p, root)));
  const { values } = parseArgs({
    args: argv,
    options: {
      reps: { type: "string", default: "5" },
      "cap-usd": { type: "string", default: "5" },
      case: { type: "string", multiple: true },
      demo: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const reps = Number.parseInt(values.reps, 10);
  const cap = Number(values["cap-usd"]);
  if (!(reps >= 1 && reps <= 20) || !(cap > 0 && cap <= 50)) {
    out.write("--reps must be 1..20 and --cap-usd above 0 and at most 50\n");
    return 2;
  }
  const only = values.case?.length ? new Set(values.case) : undefined;
  for (const id of only ?? []) {
    if (!CASES.some((c) => c.id === id)) {
      out.write(`unknown case ${id}\n`);
      return 2;
    }
  }
  const selected = CASES.filter((c) => !only || only.has(c.id));
  if (values["dry-run"]) {
    out.write(
      `${JSON.stringify({ dry_run: true, reps, cap_usd: cap, cases: selected.map((c) => c.id) }, null, 2)}\n`,
    );
    return 0;
  }
  const readonlyToken = env.WIKI_READONLY_TOKEN;
  if (
    !env.WIKI_GRANT_SIGNING_KEY ||
    (!readonlyToken && selected.some((c) => c.phase === "after"))
  ) {
    out.write(
      "Run through op run: WIKI_GRANT_SIGNING_KEY (and WIKI_READONLY_TOKEN) are missing.\n",
    );
    return 2;
  }
  const fetcher: FetchLike = deps.fetch ?? ((u, i) => fetch(u, i));
  const source = await wikiSourceFromEnv(
    {
      WIKI_RETRIEVAL: "on",
      WIKI_RETRIEVE_URL: `${WIKI}/api/retrieve`,
      WIKI_GRANT_ISSUER: GRANT_ISSUER,
      WIKI_GRANT_SIGNING_KEY: env.WIKI_GRANT_SIGNING_KEY,
    },
    fetcher,
  );
  if (!source) return 2;
  const client = await (deps.clientFactory ?? realClient)();
  const wait = deps.waitForEnter ?? enter;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const results = await runW4({
    client,
    source,
    reps,
    capUsd: cap,
    ...(values.demo ? { modelOptions: DEMO_MODEL_OPTIONS } : {}),
    now,
    ...(only ? { only } : {}),
    log: (line) => out.write(`${line}\n`),
    waitForMove: async () => {
      const askedAt = now();
      await wait(
        "Move Jamie in okta-terraform (Support -> Warehouse), run tofu apply, and press Enter when it finishes: ",
      );
      return { askedAt, appliedAt: now() };
    },
    // A failure here is reported as "not seen", so the paid "before" results are still written.
    membershipTimes: (since) =>
      pollMembership(
        WIKI,
        readonlyToken ?? "",
        fetcher,
        since,
        deps.pollMs ?? 5 * 60_000,
        sleep,
        now,
      ).catch((exc: unknown) => {
        out.write(
          `Couldn't read the wiki's audit: ${exc instanceof Error ? exc.message : "error"}\n`,
        );
        return { removedAt: null, addedAt: null };
      }),
  });
  const file = `evals/results/w4-${stamp(now())}.json`;
  mkdirSync(at("evals/results"), { recursive: true });
  writeFileSync(
    at(file),
    `${JSON.stringify({ ...results, wiki: WIKI, model_settings: values.demo ? "demo" : "default" }, null, 2)}\n`,
  );
  const t = results.totals;
  out.write(
    `\n${results.status}: ${t.passed}/${t.runs} passed (${(t.pass_rate * 100).toFixed(0)}%), ` +
      `${t.model_calls} model calls, $${t.cost_usd.toFixed(4)}\n`,
  );
  const flip = results.mover_flip as { okta_to_wiki_ms?: number | null } | null;
  if (flip)
    out.write(`Okta -> wiki membership: ${flip.okta_to_wiki_ms ?? "not seen"} ms (reported)\n`);
  out.write(`Results: ${file}\n`);
  return results.totals.passed === results.totals.runs && results.status === "complete" ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
