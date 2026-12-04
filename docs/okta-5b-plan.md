# Plan: tickets in an Okta session (step 5b)

Written 2026-11-29 for Skylar (@gayrobot), checked against `main` at `3dff9a1`. Signed off by Skylar on 2026-11-29 (items 1, 2, 3 and 5). Item 4 waits for the probe. Only 5b.1, the probe, is built (#60, merged 2026-11-30, live). Skylar set `OKTA_AGENT_CLIENT_SECRET` and ran it on 2026-12-04: Okta refused the exchange before issuing anything (see "Probe result"). **Closed 2026-12-04 (Skylar): this free developer org doesn't run Okta's token exchange, and finding out why isn't worth pursuing. 5b.2 to 5b.4 won't be built as written.** What tier 3 does instead is open (see "After the probe"). Step 5 of `docs/okta-demo-sign-in-plan.md` was split. 5a (sign-in, #52) is live, and Jamie's first sign-in worked on 2026-11-29. This is 5b.

## What 5b adds

After signing in on `/signin/`, a person can file a ticket and the agent works it with their Okta identity. Every tool call gets its own token from Okta's On-Behalf-Of token exchange: the requester as `sub`, the agent as the client, one scope. A write waits for Approve from whoever is signed in on the helpdesk side, and the gate checks that approver's Okta identity. The rules are the ones `/demo/` already enforces with the dev issuer (`docs/identity-plan.md`). What changes is that Okta issues the tokens.

## What isn't known yet

The code on the resource side is built (`OktaGrantVerifier`, `OktaResources` in `web/src/okta.ts`), but no Okta token exchange has ever run. Three things the design depends on haven't been seen:

1. **Whether the exchange works on this authorization server at all.** `okta-terraform/auth_server.tf` says a trusted-server entry for itself was tried on 2026-11-27, Okta answered 401, and it was removed, "Confirm token exchange works end to end before relying on this." `docs/operator-checklist.md` (Agent app line) still says to add that trusted-server entry. The two disagree, and only a live exchange settles it.
2. **What the exchanged token looks like.** `OktaGrantVerifier` requires `act.sub` and `cid` to be the agent app, and `scp` to be exactly one scope. If Okta's token has no `act` claim, every grant would be refused. Loosening that check is a security decision (sign-off item 4), not something to change quietly.
3. **Whether a tool scope can be asked for.** The sign-in asks for `openid` only (`web/src/okta-sign-in.ts`), so the person's token carries no tool scopes. Okta's exchange may or may not grant `directory:read` from that token.

So phase 5b.1 is a probe, and nothing else is built until it answers these.

## Probe result, 2026-12-04

Skylar signed in on hddemo.damiano.dev as Jamie (requester side, 20:19:23 UTC) and Casey (helpdesk side, 20:19:30 UTC). Both sign-ins worked. Each ran one exchange for `runbooks:read`, and Okta refused both the same way:

| Where | What it said |
| --- | --- |
| Site's sign-in log (`okta_exchange_probe`) | `result refused`, Okta HTTP 400, `invalid_grant`, for both |
| Okta System Log | `app.oauth2.as.token.grant`, FAILURE, actor Savory Air Helpdesk Agent (`0oa1adcg989zGiWws698`, the agent app), reason `invalid_grant_type_or_token_exchange_sku_not_enabled`, for both |

The answers to the three questions:

1. **Does the exchange work on this authorization server? Not yet.** Okta stops at its grant-type or licence check. It authenticated the agent app (the System Log names it), so the client secret is right. It never looked at the subject token, so the trusted-server question from 2026-11-27 (a 401) wasn't reached. `okta-terraform` on `main` already registers the token-exchange grant on the agent app (`apps.tf`) and allows it in the policy rule (`auth_server.tf`, `helpdesk-app-access`, which lists the agent as a client). So the cause is one of two things, and only the Admin Console can say which:
   - **a. The live org doesn't match `okta-terraform`.** The grant isn't ticked on the app or the rule. Fix: `tofu plan` and apply (Skylar).
   - **b. The org doesn't have token exchange.** Okta's error names a SKU, and On-Behalf-Of token exchange sits with API Access Management. An Okta community answer reads a similar failure as a missing licence. That is a reading of the error name, not Okta documentation. Fix: none in config. 5b would need another design (below).
2. **What the exchanged token looks like: still unknown.** No token was issued. Sign-off item 4 stays open.
3. **Whether a tool scope can be asked for from an `openid`-only token: still unknown.** Okta refused before it checked scopes.

**Also from this run (open from 5a):** both ID tokens carry `idp` `0oa1adp6a8ko01Sbb698` (the demo IdP, `OKTA_DEMO_IDP_ID`) and `amr` `pwd`. So `amr` alone doesn't tell a demo-IdP sign-in from Morgan's Okta password sign-in; `idp` does. Nothing is coded against either until Morgan's values are seen too.

**Leaving the secret set** is harmless: each public sign-in adds one refused exchange to the log and Okta's System Log, and nothing else. Skylar can delete it (`npx wrangler secret delete OKTA_AGENT_CLIENT_SECRET`) and set it again for the second probe.

### Telling a from b (Skylar, Admin Console, read only)

1. Applications → **Savory Air Helpdesk Agent** → General → General Settings → Edit. Under **Grant type**, is **Token Exchange** offered, and is it ticked? Cancel without saving.
2. Security → API → Authorization Servers → **savory-air-helpdesk** → Access Policies → **savory-air-helpdesk** → rule **helpdesk-app-access** → Edit. Is **Token Exchange** ticked under grant types? Cancel without saving.

- Offered on both and ticked on both: **b** is most likely, or the org needs the feature switched on (Settings → Features, look for token exchange or On-Behalf-Of). Ask Okta support only if neither shows it.
- Offered but not ticked somewhere: **a**. Run `tofu plan` in `okta-terraform`; it should show the grant being added. Apply, then sign in again for a second probe.
- Not offered on the app at all: **b**.

### If it's b

Two ways on, for Skylar to choose; neither is planned in detail until the answer is known:

- **Keep the dev issuer for delegated grants.** Okta signs people in (5a, live); the Worker's in-memory dev issuer mints each tool grant, as `/demo/` does today. This breaks the CLAUDE.md rule that an Okta session never builds a dev issuer, so it needs Skylar's decision first, and the page would have to say Okta isn't issuing the grants.
- **Stop 5b at sign-in.** Tier 3 shows real Okta sign-in and approver identity; ticket runs stay on `/demo/`. The plan and the site say why.

## After the probe, 2026-12-04

Skylar checked the Admin Console: **Token Exchange** is ticked on the agent app and on the `helpdesk-app-access` rule, and the server's metadata lists `token-exchange` for the agent's client ID. So the live org matches `okta-terraform`, and cause **a** is ruled out. That leaves **b**: the org has custom authorization servers but not the On-Behalf-Of exchange. Skylar decided not to pursue it: it's a free developer org.

What that means:

- **Okta sign-in (5a) stays live** and unchanged: Jamie and Casey through the demo IdP, the approver's identity on the helpdesk side, the sign-in log.
- **5b.2 to 5b.4 aren't built as written.** Okta can't mint per-tool grants here. The 5b.3 plan below is kept only as the record of the design.
- **The probe stays in the code**, off unless `OKTA_AGENT_CLIENT_SECRET` is set. With the secret set, every public sign-in adds one refused exchange to the log and to Okta's System Log. Skylar may delete it: `cd web && npx wrangler secret delete OKTA_AGENT_CLIENT_SECRET`.
- **Ticket runs with delegated grants stay on `/demo/`**, with the in-memory dev issuer, as today.

**Open, Skylar's call:** the two ways on under "If it's b". Stopping 5b at sign-in changes no rule. Letting an Okta session use the dev issuer for tool grants changes the CLAUDE.md rule that an Okta session never builds one, so it needs Skylar's decision before any plan.

## 5b.3 plan (not built: Okta's exchange isn't available in this org)

5b.3 doesn't start until a probe logs `result granted`. The second probe answers questions 2 and 3, and the plan below assumes the token looks the way Okta documents it (`act.sub` = the agent app, `cid` = the agent app, `scp` = the one scope). If it doesn't, the parts marked **depends** change and come back for sign-off.

**What gets built, in one PR:**

1. **`web/src/okta-exchange.ts`:** `exchangeForAgent` stays as is. A new `OktaGrantSource` wraps it: `grant(scope)` exchanges the held requester token for exactly that scope, verifies the result with `OktaGrantVerifier` (lifetime cap `OKTA_GRANT_MAX_SECONDS`), and returns it. It never caches a grant; each tool call gets its own, single use through the replay cache.
2. **`Session` accepts `issuerKind: "okta"`** (today it throws). An Okta session is fixed to the Okta issuer when it's created, never builds a dev issuer, and refuses dev-issuer approvers (the gate's mixed-issuer check gets its first Okta test).
3. **Who the requester is:** the requester side's signed-in identity in the tier 3 store, by its handle. The email in a run request is ignored; if it differs from the signed-in identity, the run is refused and logged.
4. **Who approves:** only the helpdesk side's signed-in identity, by its handle. The page sends a proposal id and a decision, never a name. The approver's Okta token must be unexpired at the moment of Approve, and the approval receipt names its `jti`.
5. **Writes:** no write grant is exchanged before the approval receipt exists. The write's exchange happens after Approve, with the requester's token, which must still be valid then.
6. **Expiry fails closed everywhere:** requester token expired mid-run → the next tool call is refused, the run escalates, the page says "sign in again"; approver token expired before Approve → the proposal is denied.
7. **Two lifetime caps** replace `OKTA_TOKEN_MAX_SECONDS`: `OKTA_SUBJECT_MAX_SECONDS` (900) and `OKTA_GRANT_MAX_SECONDS` (300), as sign-off item 2 chose, if 5b.2 shows Okta applies them per grant type.
8. **Logs:** every grant logs `jti`, scope, `cid`, `act_sub` and lifetime. Never a token.
9. **`/api/runs` still answers 501 in Okta sessions** until 5b.4 adds the page.

**Tests (fake Okta, no network):** a good exchange; a grant with no `act`, the wrong `act.sub`, the wrong `cid`, two scopes, the wrong audience, a lifetime over the cap, or a replayed `jti` (**depends** on question 2 for the `act` cases); a requester token expiring mid-run; an approver token expiring before Approve; a dev-issuer approver in an Okta session; a run request naming someone other than the signed-in requester; a write grant requested before the receipt. Every one is refused and logged. `npm run check` passes, and the Workers-runtime fetch test covers the new fetch.

**For Skylar to sign off:**

- **A. The shape above.**
- **B. Item 4 stays open** until the second probe. If the token has no `act`, 5b.3 pauses for that decision rather than loosening the verifier.
- **C. Morgan:** 5b.3 lets Morgan approve only through the existing admin check (`sub`, `directory-admins`, password method). It doesn't use `idp` or `amr`.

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
4. **Moot (2026-12-04): Okta issues no exchanged grant in this org.** Kept for the record. If Okta's grant has no `act` claim: accept `cid` plus the token-exchange grant as proof of the agent, or stop and look for another way. The first weakens what a grant proves, and the doc would say so.
5. **The secret's name: signed off 2026-11-29.** `OKTA_AGENT_CLIENT_SECRET`, set only by Skylar.
