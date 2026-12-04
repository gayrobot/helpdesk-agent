// The static pages' Lab conventions: the LAB mark leads to the list of all demos on
// damiano.dev, and the home page closes with one line pointing there. No hub, no list.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const PAGES = ["index.html", "ask/index.html", "demo/index.html", "signin/index.html"];

function page(path: string): string {
  return readFileSync(new URL(`../public/${path}`, import.meta.url), "utf8");
}

for (const path of PAGES) {
  test(`${path}: the LAB mark links to damiano.dev/work`, () => {
    const marks = page(path).match(/<a class="lab-mark"[^>]*>LAB<\/a>/g) ?? [];
    assert.deepEqual(marks, [
      '<a class="lab-mark" href="https://damiano.dev/work/" rel="noopener" title="All the demos">LAB</a>',
    ]);
  });
}

test("the home page closes with one line pointing to the other demos", () => {
  const html = page("index.html");
  const foot = html.match(/<footer class="page-foot">([\s\S]*?)<\/footer>/)?.[1] ?? "";
  const text = foot.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
  assert.ok(text.includes("Savory Air is invented. See the other demos at damiano.dev/work."));
  assert.equal(
    html.split("damiano.dev/work").length - 1,
    3,
    "LAB mark plus the closing line's link",
  );
});
