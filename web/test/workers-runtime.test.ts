// The Workers runtime differs from Node in places the unit tests (run on Node) can't see.
// This pins the ones that have broken the live site.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const SRC = new URL("../src/", import.meta.url).pathname;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sources(join(dir, e.name))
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
