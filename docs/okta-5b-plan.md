# Plan: tickets in an Okta session (step 5b)

Written 2026-11-29 for Skylar (@gayrobot), checked against `main` at `3dff9a1`. Signed off by Skylar on 2026-11-29 (items 1, 2, 3 and 5). Item 4 waits for the probe. Only 5b.1, the probe, is built (#60, merged 2026-11-30, live). It stays off until Skylar sets `OKTA_AGENT_CLIENT_SECRET`. 5b.2 to 5b.4 are not built. Step 5 of `docs/okta-demo-sign-in-plan.md` was split. 5a (sign-in, #52) is live, and Jamie's first sign-in worked on 2026-11-29. This is 5b.

## What 5b adds

After signing in on `/signin/`, a person can file a ticket and the agent works it with their Okta identity. Every tool call gets its own token from Okta's On-Behalf-Of token exchange: the requester as `sub`, the agent as the client, one scope. A write waits for Approve from whoever is signed in on the helpdesk side, and the gate checks that approver's Okta identity. The rules are the ones `/demo/` already enforces with the dev issuer (`docs/identity-plan.md`). What changes is that Okta issues the tokens.

## What isn't known yet

The code on the resource side is built (`OktaGrantVerifier`, `OktaResources` in `web/src/okta.ts`), but no Okta token exchange has ever run. Three things the design depends on haven't been seen:

1. **Whether the exchange works on this authorization server at all.** `okta-terraform/auth_server.tf` says a trusted-server entry for itself was tried on 2026-11-27, Okta answered 401, and it was removed, "Confirm token exchange works end to end before relying on this." `docs/operator-checklist.md` (Agent app line) still says to add that trusted-server entry. The two disagree, and only a live exchange settles it.
2. **What the exchanged token looks like.** `OktaGrantVerifier` requires `act.sub` and `cid` to be the agent app, and `scp` to be exactly one scope. If Okta's token has no `act` claim, every grant would be refused. Loosening that check is a security decision (sign-off item 4), not something to change quietly.
3. **Whether a tool scope can be asked for.** The sign-in asks for `openid` only (`web/src/okta-sign-in.ts`), so the person's token carries no tool scopes. Okta's exchange may or may not grant `directory:read` from that token.

So phase 5b.1 is a probe, and nothing else is built until it answers these.

## Token lifetime

**The problem.** Okta's access tokens live 5 minutes (`access_token_lifetime_minutes = 5`, the lowest value Okta allows), and there's no refresh grant. In a ticket:

- The requester's token must still be valid at every exchange. That includes the write's exchange, which happens after Approve.
- The approver's token must still be valid when they click Approve.
- An approval can wait 5 minutes (`APPROVAL_TIMEOUT_MS`).

A ticket filed 3 minutes after sign-in, with a 3-minute approval wait, fails.

**Fixed whichever option is picked:**

- Every expiry fails closed: the proposal is denied, the run escalates, and the page says "sign in again".
- No write grant is ever exchanged before the approval receipt exists.
- No refresh tokens (`docs/identity-plan.md`: "No refresh tokens").

**Options:**

- **A. Two policy rules: sign-in tokens 15 minutes, exchanged grants 5 minutes. Chosen by Skylar on 2026-11-29.** This needs one Okta policy rule per grant type, each with its own lifetime. 15 minutes matches the dev issuer's subject tokens (`SUBJECT_TOKEN_SECONDS`). Grants stay at Okta's minimum, single use through the replay cache. The Worker then needs two maximums instead of one `OKTA_TOKEN_MAX_SECONDS`: `OKTA_SUBJECT_MAX_SECONDS` and `OKTA_GRANT_MAX_SECONDS`. *To confirm in the probe:* that Okta applies the token-exchange rule's lifetime to the exchanged tokens. Okta matches a rule by grant type, and the docs suggest it works this way, but it hasn't been seen.
- **B. One rule at 15 minutes for both.** Simpler, but every delegated grant then lives 15 minutes. That's three times the dev issuer's 60 seconds, against a design that wants grants short.
- **C. Keep 5 minutes and fail closed.** No Okta change, but most tickets with an approval would hit the expiry. Not a good demo.

## Phases

Each phase is its own PR and must be verified before the next one starts.

| Phase | What | Done when |
| --- | --- | --- |
| **5b.1 Probe** | `OktaExchange` in `web/src/okta.ts`: `POST <issuer>/v1/token` with the token-exchange grant, the person's token as `subject_token`, one `scope`, the API audience, and the agent app's client ID and secret over HTTP Basic. Right after a successful sign-in, the site exchanges once for `runbooks:read`. It logs only the result's shape: claim names, `cid`, `scp`, whether `act` exists and its `sub`, `exp − iat`, `jti`. Never the token. Failures log Okta's status and error code, the same way as #55. Off unless the agent secret is set. | One live sign-in (Skylar's) logs a grant's shape, or Okta's exact refusal. The three questions above are answered in this doc. |
| **5b.2 Okta policy** | If needed: the okta-terraform change for option A (a second policy rule), or the trusted-server fix. Made in a PR to okta-terraform; Skylar applies it. | `tofu plan` is clean after the apply. A second probe shows the lifetimes picked in sign-off item 2. |
| **5b.3 Okta runs** | `Session` accepts `issuerKind: "okta"` (today it throws). An Okta `SignIn` holds the verified token from the tier 3 identity and implements `grant()` with `OktaExchange`. A run's requester is the **requester side's signed-in identity**, never the email in the request body. An approver comes only from the **helpdesk side's signed-in identity**, by its handle, never a name the page sends. The gate's mixed-issuer refusal gets its first Okta test. Expiry fails closed as above. | Unit tests with a fake Okta cover: the exchange; a grant with no or the wrong `act`, a wrong `cid` or two scopes; a requester token expiring mid-run; an approver token expiring before Approve; a dev-issuer approver in an Okta session; a requester that doesn't match the signed-in side. All of them are refused and logged. `npm run check` passes. |
| **5b.4 Page and deploy** | `/signin/` gets a ticket box once the requester side is signed in, and the Approve/Deny panel for the helpdesk side, reusing `/demo/`'s pieces. `/api/runs` stops answering 501 in Okta sessions. Same budget, Turnstile and per-visitor limits as tier 2, because Jamie and Casey are public. Deploy from green `main`. | Skylar files the MFA ticket as Jamie, approves as Casey (or Morgan) and sees the write land in the session's directory copy. The log shows each grant's `jti`, scope and lifetime. |

New Okta-facing fetches are checked against the Workers runtime, not just Node: no `redirect: "error"` (#56, guarded by `web/test/workers-runtime.test.ts`), and anything else new to Workers is tried in a scratch Worker under `wrangler dev` first.

## What stays the same

- **Writes change only the session's copy of the directory.** No tool handler talks to Okta. Okta issues tokens. The directory is still `directory.json`.
- **Tokens stay in the session's memory**, as in 5a. A restart signs everyone out. No token goes into a log, prompt, tool result or page. Only the `jti` does.
- **Group membership is still looked up in the directory at call time**, not read from a token claim.
- **Morgan's admin check** keeps using `sub`, `directory-admins` membership and the password method. Nothing is coded against the ID token's `idp` or `amr` until Skylar has sent the values from a live sign-in (still open from 5a).

## Who does what

- **Skylar:** sets the agent secret with `cd web && npx wrangler secret put OKTA_AGENT_CLIENT_SECRET`. The value comes from the **Savory Air Helpdesk Agent** app's General tab, not the sign-in app's. Skylar also applies the okta-terraform change, does every live sign-in, and is the only one to click Approve on the deployed site.
- **Claude Code:** writes the PRs, deploys merged green commits, and adds `OKTA_AGENT_CLIENT_ID` (a public ID, from `tofu output agent_client_id`) to `web/wrangler.jsonc`. It never reads, sets or prints the agent secret.
- **CLAUDE.md** gets the same line for `OKTA_AGENT_CLIENT_SECRET` that `OKTA_SIGN_IN_CLIENT_SECRET` has.

## Sign-off items

1. **Plan shape: signed off 2026-11-29.** Probe first, then policy, Okta runs, and the page, each phase verified before the next.
2. **Token lifetime: decided 2026-11-29, option A** (sign-in tokens 15 minutes, grants 5 minutes). If the probe shows Okta doesn't apply a separate lifetime per grant type, this comes back for a decision.
3. **Agent client authentication: signed off 2026-11-29, a client secret**, not `private_key_jwt`. `private_key_jwt` would be a second long-lived signing key in the Worker, which CLAUDE.md reserves for Skylar's decision. Okta's exchange guide shows a client secret over HTTP Basic.
4. **Open until the probe. If Okta's grant has no `act` claim:** accept `cid` plus the token-exchange grant as proof of the agent, or stop and look for another way. The first weakens what a grant proves, and the doc would say so.
5. **The secret's name: signed off 2026-11-29.** `OKTA_AGENT_CLIENT_SECRET`, set only by Skylar.
