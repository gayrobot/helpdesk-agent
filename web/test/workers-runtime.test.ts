// The Workers runtime differs from Node in places the unit tests (run on Node) can't see.
// This pins the ones that have broken the live site.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const SRC = new URL("../src/", import.meta.url).pathname;
// src/node/ is Node-only (evals, keygens, the dev server wrapper): it never runs on workerd.
const NODE_ONLY = join(SRC, "node");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? join(dir, e.name) === NODE_ONLY
        ? []
        : sources(join(dir, e.name))
      : e.name.endsWith(".ts")
        ? [join(dir, e.name)]
        : [],
  );
}

test('workers runtime: no fetch uses redirect "error" (workerd throws on it)', () => {
  const offenders = sources(SRC).filter((f) =>
    /redirect:\s*["']error["']/.test(readFileSync(f, "utf8")),
  );
  assert.deepEqual(offenders, []);
});
