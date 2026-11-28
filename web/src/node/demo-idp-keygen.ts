/**
 * `npm run -s demo-idp:keygen | npx wrangler secret put DEMO_IDP_SIGNING_KEY`: a new RSA
 * signing key for the demo IdP, straight into the Worker secret (Skylar only, CLAUDE.md).
 *
 * The private key goes to stdout only when stdout is a pipe: it refuses a terminal, so the
 * key is never shown on screen or kept in scrollback. Only the new `kid` goes to stderr.
 * Rotating: run it again. Okta refetches the key set when it sees the new `kid`.
 */
import { generateSigningJwk, loadSigningKey } from "../demo-idp.ts";

if (process.stdout.isTTY) {
  process.stderr.write(
    "Refusing to print a private key to a terminal. Pipe it into the secret:\n" +
      "  npm run -s demo-idp:keygen | npx wrangler secret put DEMO_IDP_SIGNING_KEY\n",
  );
  process.exit(1);
}
const jwk = JSON.stringify(await generateSigningJwk());
const { kid } = await loadSigningKey(jwk);
process.stdout.write(jwk);
process.stderr.write(`new demo IdP signing key, kid ${kid}\n`);
