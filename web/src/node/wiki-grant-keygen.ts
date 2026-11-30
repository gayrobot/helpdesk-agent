/**
 * `npm run -s wiki-grant:keygen`: a new P-256 wiki-grant signing key (W4-A), as a private
 * JWK on stdout, for Skylar to store in 1Password (savory-wiki docs/w4-runbook.md). Skylar
 * only: Claude Code never runs it (CLAUDE.md).
 *
 * It refuses a terminal (the key would be on screen and in scrollback) and a regular file
 * (it would be on disk). Only a pipe or a `$(...)` capture is accepted.
 */
import { fstatSync } from "node:fs";

import { generateWikiGrantJwk } from "../wiki-grant-key.ts";

if (process.stdout.isTTY || fstatSync(1).isFile()) {
  process.stderr.write(
    "Refusing to write a private key to a terminal or a file. Pipe or capture it.\n",
  );
  process.exit(1);
}
process.stdout.write(await generateWikiGrantJwk());
process.stderr.write("new wiki-grant signing key (P-256)\n");
