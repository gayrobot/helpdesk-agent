/**
 * `... | npm run -s wiki-grant:public`: reads the wiki-grant private JWK on stdin and prints
 * only its public half, for the wiki's RETRIEVE_ISSUER_KEY. The private part is never
 * printed.
 */
import { publicJwkOf } from "../wiki-grant-key.ts";

const chunks: Buffer[] = [];
for await (const c of process.stdin) chunks.push(c as Buffer);
try {
  process.stdout.write(publicJwkOf(Buffer.concat(chunks).toString("utf8").trim()));
} catch (exc) {
  process.stderr.write(`${exc instanceof Error ? exc.message : "bad key"}\n`);
  process.exit(1);
}
