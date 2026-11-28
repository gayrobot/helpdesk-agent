# Okta demo sign-in: passwordless, public, helpdesk app only

Proposal for Skylar's sign-off, 2026-11-28. Nothing here is built or applied yet.

## What Skylar asked for (2026-11-28)

- The synthetic personas sign in through Okta **without a password**, and the sign-in is **untrusted**: any device, any network, and the visitor proves nothing about who they are.
- **Anyone can run the demo** as those personas. Nobody is given a password, a factor or a key to do it.
- The sign-in policy is **for the helpdesk app only**. A persona can't reach the Okta End-User Dashboard, the Admin Console, or any other app in the tenant.
- The demos stay **non-destructive** (they already are: writes change only a session's copy of `directory.json`).
- **The admin is always Skylar**, `hi@damiano.dev`. That covers both the Okta org administrator and the helpdesk's admin side (record edits, `directory-admins`). Skylar confirmed both readings on 2026-11-28.
- "Untrusted" means: no managed or registered device, no network zone, and no factor the visitor owns.

## The problem with a policy alone

Okta Identity Engine has no zero-factor sign-in. Every app sign-in policy rule needs at least one authenticator, and each one is either a secret (password, security question), something tied to one device (Okta Verify, a passkey), or a mailbox or phone (email, SMS). `example.test` has no mailbox. So there are three options for "anyone signs in as Jamie with nothing handed out":

1. **Publish a password.** Rejected in `docs/plan.md` already: anyone could change it, enroll MFA and lock the persona out.
2. **One shared authenticator** (a passkey on a shared device, say). That doesn't work for a public site.
3. **Let the site vouch for the persona.** Okta trusts the helpdesk site as an external identity provider, but only for the helpdesk app and only for the demo personas. The visitor picks a persona on the site, the site asserts that persona to Okta, and Okta issues the real tokens. **This is the recommendation.**

Option 3 is still real identity integration. Okta runs the authorization server, the app sign-in policy, the session, the token exchange and the System Log. The only part that's simulated is the *authentication* step, which is honest for a demo where anyone may be Jamie. The page says so.

## Recommended design

### The flow

1. The visitor clicks **Sign in with Okta as Jamie** (or Casey) on `hddemo.damiano.dev`.
2. The browser goes to Okta's `/authorize` for the `Savory Air Helpdesk` app, Authorization Code with PKCE as already configured, with `login_hint=jamie@example.test` and the demo IdP's `idp` parameter.
3. An Okta **IdP routing rule** that applies to this app only sends the sign-in to the **Savory Air Demo IdP**, a small OIDC provider in the Worker (`/demo-idp/...`).
4. The demo IdP shows a persona picker behind Turnstile. It asserts only the persona the visitor picked, and only one of the two public personas.
5. Okta links the assertion to the existing Okta user (no creation, no profile update), checks the app's sign-in policy, starts a short session, and sends the code back to the site.
6. The site exchanges the code, verifies Okta's RS256 token (`web/src/okta.ts`, already built), and continues as tier 3 does today, including the agent's On-Behalf-Of token exchange.

### Who can sign in, and how

| Principal | Okta login | How they sign in | Reaches |
| --- | --- | --- | --- |
| Jamie Rivera (requester) | `jamie@example.test` | Demo IdP only, anyone | Helpdesk app only |
| Casey Nguyen (`it-support`) | `casey.nguyen@example.test` | Demo IdP only, anyone | Helpdesk app only |
| Skylar (Okta admin, helpdesk admin, `directory-admins`) | `hi@damiano.dev` | Okta's own sign-in with a phishing-resistant factor (passkey or Okta Verify with biometrics). Never the demo IdP. | Admin Console, Dashboard, helpdesk app |
| Morgan Hale | `morgan.hale@example.test` | Nobody signs in (no password, not linkable) | Nothing. Stays in Okta for the lifecycle demo only. |

Morgan leaves `directory-admins` and `helpdesk-app-users` in Okta. Skylar joins `directory-admins` and `helpdesk-app-users`. Okta's admin roles stay on Skylar's account alone.

### Okta objects (all in `okta-terraform`)

New group **`helpdesk-demo-personas`** (Jamie, Casey). It holds every demo-only policy and is the only group the demo IdP can link to. Like `helpdesk-app-users`, it carries no authority and goes in no token.

1. **Demo identity provider** `Savory Air Demo IdP` (`okta_idp_oidc`), pointing at the Worker's `/demo-idp` endpoints:
   - account linking: automatic, **filtered to `helpdesk-demo-personas`** (`account_link_group_include`), matched on login. Auto-link filters are Early Access, so Skylar may need to turn the feature on first.
   - just-in-time provisioning **off** (`provisioning_action = "DISABLED"`; the provider defaults to `AUTO`, so it must be set). Okta's docs: with this off, a sign-in whose IdP user doesn't link to an existing user is rejected.
   - profile updates on sign-in **off** (`profile_master = false`)
2. **IdP routing rule** (`okta_policy_rule_idp_discovery`) at priority 1: when the app is `Savory Air Helpdesk`, route to the demo IdP. The site also passes `idp=<demo IdP id>` on `/authorize`, which skips Okta's sign-in widget. **Routing only steers; it doesn't restrict.** Anyone can start the demo IdP flow against any app by passing `idp=`. "Helpdesk app only" therefore comes from items 3 and 4 and app assignment, not from this rule.
3. **Helpdesk app sign-in policy** (`okta_app_signon_policy`, its own policy, not the shared default), in order:
   1. `helpdesk-demo-personas`: allow with "Any 1 factor type / IdP", no extra factor, re-authenticate every time.
   2. `directory-admins`: allow with a phishing-resistant factor (Skylar). The IdP path can't satisfy it.
   3. Catch-all: deny.
4. **Every other app is closed to the group:**
   - **Okta Dashboard and Admin Console:** a priority-1 rule (`okta_app_signon_policy_rule`, `access = "DENY"`, on the policy id from `data "okta_app_signon_policy"`) that denies `helpdesk-demo-personas`. These two built-in apps are the ones every user can reach. The Admin Console also enforces MFA, and the personas have none.
   - **Other apps:** the personas are assigned to the helpdesk sign-in app only, so Okta refuses any other app. The helpdesk agent's API Services app isn't a sign-in app.
   - **Apps added later:** the `okta-terraform` README gets a rule that any new app's sign-in policy starts with the same deny rule.
5. **Global session policy** (`okta_policy_signon` and rule) for `helpdesk-demo-personas`: max lifetime 15 minutes, max idle 5 minutes, no persistent cookie. An "IdP only" session condition is Early Access through Okta Support and isn't counted on here.
6. **Authenticator enrollment policy** (`okta_policy_mfa`, `is_oie = true`) for `helpdesk-demo-personas`: every authenticator **not allowed**, so a visitor can't enroll a factor and take the persona over. Okta usually keeps the password authenticator required unless the org is set up for password-optional sign-in; to confirm.
7. **Password policy** (`okta_policy_password` and rule) for `helpdesk-demo-personas`: email, SMS, call and question recovery inactive; reset, unlock and change denied. No password is ever set.
8. **Profile edits:** Okta has no per-group switch. The Dashboard deny (item 4) already removes the settings page, and changing a profile needs re-verification with authenticators the personas don't have. If that isn't enough, mark the profile attributes read-only for end users.

**Creating the users without a password.** Okta's API can create an active user with a `FEDERATION` credential provider and no password. The Terraform `okta_user` resource (8.0.0) can't: it always sends a password block, and with none the user lands as `PROVISIONED` (awaiting an activation email that `example.test` can't receive). Two ways, to settle in a live test:
- **A:** if a `PROVISIONED` user can sign in through the IdP, keep Terraform as is.
- **B:** otherwise Skylar creates Jamie and Casey again through the API with the federation provider, then imports them into state (`tofu import`), and `tofu plan` must show no change. Claude Code never imports over live objects without Skylar.

### How a takeover is stopped

The risk with option 3 is the site vouching for someone it shouldn't. Each case and what stops it:

| Attempt | Stopped by |
| --- | --- |
| The demo IdP asserts `hi@damiano.dev` | The link filter (Skylar isn't in `helpdesk-demo-personas`), and Skylar's own rules require a factor the IdP path can't satisfy |
| The demo IdP asserts Morgan, a lifecycle leaver, or any other user | The link filter |
| The demo IdP asserts a login that doesn't exist | Just-in-time provisioning is off, so the sign-in fails |
| The demo IdP's signing key leaks | The worst case is signing in as Jamie or Casey, which anyone can do already. The key is rotated, not a breach. |
| A visitor enrolls a factor or resets the persona | The enrollment and password policies for the group |
| A persona opens the Dashboard, the Admin Console or another app (`idp=` works against any app) | The deny rules and app assignment |
| A visitor uses a persona session for long | 15-minute session, 5-minute idle |
| Scripted sign-ins burn Okta's rate limits (about 60 a minute per client on `/authorize`, lower concurrency on the free plan) | Turnstile on the persona picker, a per-visitor limit on the IdP route, a site-wide cap below Okta's limit, and the site budget |

### Changes on the site (`web/`)

- **Demo IdP routes:** OIDC discovery, `/demo-idp/authorize` (persona picker plus Turnstile), `/demo-idp/token`, `/demo-idp/keys`. It signs ID tokens for the two public personas only, with an allowlist in code, not a lookup in `directory.json`.
- **Its signing key** is a long-lived Worker secret, because Okta fetches the public key and every isolate must sign with the same one. Skylar generates it and sets it. That needs a new rule in `CLAUDE.md` beside the dev issuer's "key only in memory" rule.
- **Okta sign-in for tier 3** (Authorization Code with PKCE, callback, session cookie), using the verifiers already built.
- **The admin side** accepts only a token whose `sub` is `hi@damiano.dev` and whose user is in `directory-admins`. Skylar's email is never sent to the model: admin edits are a human route, not an agent tool. Audit entries name the admin by Okta `uid`.
- **Page copy:** "Real Okta sign-in. The sign-in step is simulated: anyone can be Jamie. Okta still issues and checks every token."

## Decisions this changes (each needs Skylar's sign-off)

1. **`docs/plan.md`, tier 3:** tier 3 is Skylar and invited reviewers behind Cloudflare Access. With this plan, the Okta sign-in for Jamie and Casey is public, and only the admin side stays Skylar's. The paragraph "Why Okta personas aren't open to the public" gets rewritten: the reason (no published passwords) is met by the demo IdP instead.
2. **Who the admin is:** Morgan Hale stops being the helpdesk's `directory-admins` persona. Skylar's real account is the admin. It's the one real identity in the demo, and it stays out of model calls and public logs.
3. **`okta-terraform`'s "Skylar sets synthetic users' passwords"** becomes "synthetic users never have a password."
4. **A long-lived signing secret** for the demo IdP (above).
5. **Casey-filed resets:** a reset Casey files needs a *different* `it-support` person to approve. Only Casey is in Okta, so on the Okta path that approval falls to Skylar. Tier 2 (dev issuer, Casey and Theo) keeps showing the two-person case to the public.
6. **The open dev-issuer decision** (`docs/identity-plan.md`): the dev issuer and Okta still share one Worker. This plan doesn't settle it, but the demo IdP is a third signer, so the same per-route scoping applies to it.

Unchanged: Claude Code never signs in to Okta, never answers the write gate, never applies Terraform, and never runs the acceptance checks below. Every one of them is Skylar's.

## Changes to other repos (Skylar routes)

- **`okta-terraform`:** the objects above, the group moves, and a `CLAUDE.md` update. Claude Code writes the config and runs `tofu plan`; Skylar applies.
- **`identity-lifecycle-agent`:** none expected. Its Okta is a stand-in (`src/idp.ts`) and nothing there signs in as Morgan. The global session, enrollment and password policies above are scoped to `helpdesk-demo-personas`, so they don't touch Morgan or the leavers.

## Acceptance checks (Skylar runs, after the apply)

| Attempt | Expected |
| --- | --- |
| Sign in to the helpdesk site as Jamie, then as Casey, in a private window | Allowed, no password, no factor |
| As a persona, open `<org>.okta.com` (the Dashboard) | Denied |
| As a persona, open the Admin Console | Denied |
| As a persona, start sign-in to any other app in the tenant | Denied |
| Demo IdP asserts `hi@damiano.dev` (a test build with the allowlist widened, against the real IdP config) | Refused by Okta |
| Demo IdP asserts `morgan.hale@example.test` or an unknown login | Refused by Okta |
| As a persona, try to enroll a factor or start account recovery | Refused |
| Persona session after 15 minutes | Expired |
| Skylar signs in to the Admin Console | Phishing-resistant factor required, never routed to the demo IdP |
| System Log | Shows each persona sign-in as IdP authentication from the visitor's IP |

## To confirm in the console

Checked against Okta's docs and the `okta/okta` 8.0.0 provider source on 2026-11-28. Nothing found makes the design impossible. These the docs don't settle:

- **Can a `PROVISIONED` (or `STAGED`) user link and sign in through an external IdP?** This decides A or B above. Test it first, with one persona.
- **Auto-link group filters** are Early Access: is the feature on, or can Skylar turn it on?
- **Password authenticator:** can the enrollment policy for the group set it to not allowed, or does the org need password-optional sign-in turned on?
- **Does a sign-in through the IdP prompt for authenticator enrollment** even when every authenticator is not allowed?
- **The free plan's rate limits** for `/authorize` and IdP sign-ins: read them off the org's Rate Limit dashboard, and set the site's cap below them.
- **Free plan limits on identity providers:** none are listed.
- **The free plan deactivates the org after 90 days with no sign-ins.** Public demo sign-ins should keep it alive; worth knowing.

Sources: Okta's [org defaults](https://developer.okta.com/docs/reference/org-defaults/), [routing rules](https://help.okta.com/oie/en-us/content/topics/security/configure-routing-rules.htm), [external OIDC IdP](https://developer.okta.com/docs/guides/add-an-external-idp/openidconnect/main/), [app sign-in policy rules](https://help.okta.com/oie/en-us/content/topics/identity-engine/policies/add-app-sign-on-policy-rule.htm), [global session policy rules](https://help.okta.com/oie/en-us/content/topics/identity-engine/policies/add-okta-sign-on-policy-rule.htm), [first-party app policies](https://help.okta.com/oie/en-us/content/topics/identity-engine/policies/modify-first-party-app-policies.htm), and the [create user API](https://developer.okta.com/docs/api/openapi/okta-management/management/tag/User/#tag/User/operation/createUser).

## Order of work

1. Skylar signs this off, or edits it.
2. `okta-terraform` PR: group, IdP, routing rule, the four policies, the group moves. `tofu plan` by Claude Code, apply by Skylar.
3. `helpdesk-agent` PR: the demo IdP routes, with unit tests against keys generated at test time (no Okta needed).
4. `helpdesk-agent` PR: tier 3 Okta sign-in and the admin-side check.
5. Skylar runs the acceptance checks, then the deploy.
