/**
 * `npm run -s wiki-grant:keygen`: a new P-256 wiki-grant signing key (W4-A), as a private
 * JWK on stdout, for Skylar to store in 1Password (savory-wiki docs/w4-runbook.md). Skylar
 * only: Claude Code never runs it (CLAUDE.md).
 *
 * It refuses a terminal, so the key is never shown on screen or kept in scrollback.
 */
import { generateWikiGrantJwk } from "../wiki-grant-key.ts";

if (process.stdout.isTTY) {
  process.stderr.write("Refusing to print a private key to a terminal. Pipe or capture it.\n");
  process.exit(1);
}
process.stdout.write(await generateWikiGrantJwk());
process.stderr.write("new wiki-grant signing key (P-256)\n");
