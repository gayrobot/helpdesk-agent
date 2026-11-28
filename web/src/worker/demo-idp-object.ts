/**
 * The demo IdP's state (src/demo-idp.ts) as one Durable Object, so a code issued on one
 * Worker instance is redeemed, once, on any other, and the sign-in limits count across
 * the whole site. Called over RPC. Holds no key and no secret.
 */
import { DurableObject } from "cloudflare:workers";

import {
  type CodeRecord,
  DEFAULT_SIGN_IN_LIMITS,
  DemoIdpState,
  type KeyValue,
} from "../demo-idp.ts";

export class DemoIdp extends DurableObject {
  private state(): DemoIdpState {
    const storage = this.ctx.storage;
    const kv: KeyValue = {
      get: (key) => storage.get(key),
      put: (key, value) => storage.put(key, value),
      delete: (key) => storage.delete(key),
      list: (options) => storage.list(options),
    };
    return new DemoIdpState(kv, DEFAULT_SIGN_IN_LIMITS);
  }

  issueCode(codeHash: string, record: CodeRecord, now: number) {
    return this.state().issueCode(codeHash, record, now);
  }

  takeCode(codeHash: string, now: number) {
    return this.state().takeCode(codeHash, now);
  }

  allowSignIn(visitor: string, now: number) {
    return this.state().allowSignIn(visitor, now);
  }
}

/** The one instance for the whole site. */
export const DEMO_IDP_NAME = "demo-idp-v1";
