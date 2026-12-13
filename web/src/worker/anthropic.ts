/**
 * The real Anthropic client inside the Worker. With nodejs_compat, the environment is filled
 * from the ANTHROPIC_API_KEY secret binding, so the SDK reads the key itself: nothing
 * here passes, reads or logs it.
 *
 * A Worker has no platform OIDC identity, so it can't use Workload Identity Federation. The
 * secret holds a service-account key (not a legacy workspace key) scoped to the Worker's
 * own Console workspace, which has a monthly spend limit and an expiry on the key
 * (docs/operator-checklist.md, "Worker key"). Because the key is scoped to one workspace,
 * requests need no anthropic-workspace-id header.
 */
import Anthropic from "@anthropic-ai/sdk";

import { MAX_RETRIES, type MessagesClient, TIMEOUT_SECONDS } from "../client.ts";

export function makeRealClient(): MessagesClient {
  // The TypeScript SDK takes the timeout in milliseconds.
  return new Anthropic({ maxRetries: MAX_RETRIES, timeout: TIMEOUT_SECONDS * 1000 });
}
