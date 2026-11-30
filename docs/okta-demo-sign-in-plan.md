# Okta demo sign-in: passwordless, public, helpdesk app only

Signed off by Skylar on 2026-11-28, including the recommendation on gating the admin side. Nothing here is built or applied yet.

## What Skylar asked for (2026-11-28)

- The synthetic personas sign in through Okta **without a password**, and the sign-in is **untrusted**: any device, any network, and the visitor proves nothing about who they are.
- **Anyone can run the demo** as those personas. Nobody is given a password, a factor or a key to do it.
- The sign-in policy is **for the helpdesk app only**. A persona can't reach the Okta End-User Dashboard, the Admin Console, or any other app in the tenant.
- The demos stay **non-destructive** (they already are: writes change only a session's copy of `directory.json`).
- **The Okta org administrator is always Skylar**, `hi@damiano.dev`, and no one else.
- "Untrusted" means: no managed or registered device, no network zone, and no factor the visitor owns.

**Edited by Skylar, 2026-11-28:**
- **Morgan Hale is a real Okta user** and the helpdesk's admin side (`directory-admins`, record edits). Morgan has **no Okta admin role**.
- **Morgan signs in with a password only**, under a sign-in policy that allows nothing else. Skylar sets the password and gives it to the people who need the admin side. This is a deliberate trade-off: a shared password is weaker, but it's realistic for a demo admin account.
- **Jamie and Casey stay public**, through the site's sign-in (below), with no password given out. Skylar may also set a password for them in the admin console, for testing (Skylar, 2026-11-28, after the first live test; see "Live test, 2026-11-28").
- **Skylar's account is the Okta org administrator only**, not a helpdesk persona.
- **Morgan can approve:** Morgan joins `it-support` as well as `directory-admins`, as an IT director would in a real org.
- **No Cloudflare Access** in front of the admin side for now. Morgan's password is the gate (see "Gating the admin side").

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
| Morgan Hale (helpdesk admin and approver, `directory-admins` and `it-support`) | `morgan.hale@example.test` | Password only, through Okta's own sign-in. Skylar shares the password with chosen people. Never the demo IdP. | Helpdesk app only |
| Skylar (Okta org administrator) | `hi@damiano.dev` | Okta's own sign-in with a phishing-resistant factor (passkey or Okta Verify with biometrics). Never the demo IdP. | Admin Console, Dashboard. Not a helpdesk persona. |

Group membership: all three personas in `helpdesk-app-users` (as today), Casey in `it-support` (as today), and Morgan in **both** `directory-admins` and `it-support` (new: Morgan joins `it-support`). Okta's admin roles stay on Skylar's account alone; no persona has any.

### Morgan as approver

`mayApprove` (`web/src/authz.ts`) accepts an approver who is an active `it-support` member and neither the requester nor the target. Morgan qualifies by **joining `it-support`**, a data change, with no change to the rule. The other way, `directory-admins` implying approval in code, was set aside: one group would quietly carry another group's power, and a reviewer would have to know about the inheritance.

What this gives the Okta path:
- **Jamie's requests:** Casey or Morgan approves.
- **Casey's resets:** Morgan approves, so two-person approval shows with real Okta sign-in and no extra seat. Morgan is Casey's manager, which reads naturally.
- **Morgan's own requests:** Casey approves. Nobody approves their own request or a change to their own account (unchanged).

Side effects, accepted:
- Morgan gets `it-support`'s reads: full user records and the restricted runbooks (`break-glass-accounts`, `privileged-access-review`).
- Morgan can ask the agent for MFA resets, like Casey.
- `directory.json` today has Morgan in neither `it-support` nor `directory-admins`. Both are added, and tests and eval tickets that use Morgan are updated (`evals/tickets.jsonl`, `web/test/*`, the parity fixtures). The lifecycle demo's view of Morgan (IT director, master administrator) fits.

### Okta objects (all in `okta-terraform`)

Two new groups. Like `helpdesk-app-users`, they carry no authority and go in no token:
- **`helpdesk-demo-personas`** (Jamie, Casey): the demo-IdP policies, and the only group the demo IdP can link to.
- **`helpdesk-shared-password`** (Morgan): the password-only policies for an account whose password several people hold.

The policies below that close other apps, block factor enrollment and shorten sessions apply to **both** groups. The rest name the group they're for.

1. **Demo identity provider** `Savory Air Demo IdP` (`okta_idp_oidc`), pointing at the Worker's `/demo-idp` endpoints:
   - account linking: automatic, **filtered to `helpdesk-demo-personas`** (`account_link_group_include`), matched on login. Auto-link filters are Early Access, so Skylar may need to turn the feature on first.
   - just-in-time provisioning **off** (`provisioning_action = "DISABLED"`; the provider defaults to `AUTO`, so it must be set). Okta's docs: with this off, a sign-in whose IdP user doesn't link to an existing user is rejected.
   - profile updates on sign-in **off** (`profile_master = false`)
2. **IdP routing rule** (`okta_policy_rule_idp_discovery`) at priority 1: when the app is `Savory Air Helpdesk`, route to the demo IdP. The site also passes `idp=<demo IdP id>` on `/authorize`, which skips Okta's sign-in widget. **Routing only steers; it doesn't restrict.** Anyone can start the demo IdP flow against any app by passing `idp=`. "Helpdesk app only" therefore comes from items 3 and 4 and app assignment, not from this rule.
3. **Helpdesk app sign-in policy** (`okta_app_signon_policy`, its own policy, not the shared default), in order:
   1. `helpdesk-demo-personas`: allow with "Any 1 factor type / IdP", no extra factor, re-authenticate every time.
   2. `helpdesk-shared-password` (Morgan): allow with **Password** only, no second factor, re-authenticate every time. Okta's own sign-in, never routed to the demo IdP.
   3. Catch-all: deny. That includes Skylar's account, which isn't a helpdesk persona.
4. **Every other app is closed to both groups:**
   - **Okta Dashboard and Admin Console:** a priority-1 rule (`okta_app_signon_policy_rule`, `access = "DENY"`, on the policy id from `data "okta_app_signon_policy"`) that denies `helpdesk-demo-personas` and `helpdesk-shared-password`. These two built-in apps are the ones every user can reach. The Admin Console also enforces MFA, and the personas have none. Denying the Dashboard also keeps Morgan's password holders off the end-user settings page.
   - **Other apps:** the personas are assigned to the helpdesk sign-in app only, so Okta refuses any other app. The helpdesk agent's API Services app isn't a sign-in app.
   - **Apps added later:** the `okta-terraform` README gets a rule that any new app's sign-in policy starts with the same deny rule.
5. **Global session policy** (`okta_policy_signon` and rule) for both groups: max lifetime 15 minutes, max idle 5 minutes, no persistent cookie. For Morgan, the session is established by the password. An "IdP only" session condition is Early Access through Okta Support and isn't counted on here.
6. **Authenticator enrollment policy** (`okta_policy_mfa`, `is_oie = true`):
   - `helpdesk-demo-personas`: every authenticator **not allowed**, so a visitor can't enroll a factor and take the persona over. Okta usually keeps the password authenticator required unless the org is set up for password-optional sign-in; to confirm.
   - `helpdesk-shared-password`: password required, every other authenticator not allowed. Otherwise the first person to sign in as Morgan could enroll their own phone and lock everyone else out.
7. **Password policy** (`okta_policy_password` and rule):
   - `helpdesk-demo-personas`: email, SMS, call and question recovery inactive; reset and unlock denied; **change allowed**. The public never gets a password. Skylar may set one in the admin console, which only sets a temporary password, and that has to be changed at the next sign-in.
   - `helpdesk-shared-password`: the same recovery settings, with **change allowed** for the same reason. The cost: a holder can change Morgan's password and shut the others out until Skylar resets it. Only Skylar sets it, in the admin console. No expiry, so it doesn't lapse mid-demo.
   - **Lockout:** a wrong-password lockout would let anyone who knows Morgan's login lock the admin side. The policy locks after 10 failures and **unlocks itself after 15 minutes**, so a lockout is an annoyance, not an outage.
8. **Profile edits:** Okta has no per-group switch. The Dashboard deny (item 4) already removes the settings page, and changing a profile needs re-verification with authenticators the personas don't have. If that isn't enough, mark the profile attributes read-only for end users.

**Creating the users without a password.** Okta's API can create an active user with a `FEDERATION` credential provider and no password. The Terraform `okta_user` resource (8.0.0) can't: it always sends a password block, and with none the user lands as `PROVISIONED` (awaiting an activation email that `example.test` can't receive). Two ways, to settle in a live test:
- **A:** if a `PROVISIONED` user can sign in through the IdP, keep Terraform as is.
- **B:** otherwise Skylar creates Jamie and Casey again through the API with the federation provider, then imports them into state (`tofu import`), and `tofu plan` must show no change. Claude Code never imports over live objects without Skylar.

### How a takeover is stopped

The risk with option 3 is the site vouching for someone it shouldn't. Each case and what stops it:

| Attempt | Stopped by |
| --- | --- |
| The demo IdP asserts `hi@damiano.dev` | The link filter (Skylar isn't in `helpdesk-demo-personas`), and Skylar's own rules require a factor the IdP path can't satisfy |
| The demo IdP asserts Morgan, a lifecycle leaver, or any other user | The link filter. Morgan isn't in `helpdesk-demo-personas`, so the admin side always needs the password. |
| Morgan's password reaches someone it wasn't given to | They get the helpdesk admin side, which edits only that session's copy of the directory. They can't reach the Admin Console, the Dashboard or any other app. They can change the password and shut the others out (change has to stay allowed for the temporary password). Skylar resets it in the admin console and gives the new one out again. |
| Someone locks Morgan out with wrong passwords | Self-unlock after 15 minutes |
| A holder of Morgan's password approves writes | They change only that session's copy. Privileged groups and admin accounts stay refused in code, even with approval. |

### Recovering from the worst case

- **The site:** every demo session edits its own copy of the directory, so a new session starts clean. Spending is capped by the site budget. No redeploy is needed, though one is always safe.
- **Okta:** a Worker redeploy doesn't touch the tenant. Skylar resets Morgan's password, and any factor that got enrolled, in the admin console. `tofu apply` in `okta-terraform` restores the groups, apps and policies; it doesn't touch passwords or factors.
- **The one lasting harm** would be a persona reaching the Admin Console, which every persona is denied.

### Gating the admin side

Decided 2026-11-28 (Skylar, with the sign-off): **Morgan's password is the only gate**, with no Cloudflare Access.
- **For:** a leak costs little (above), and reviewers need one password and nothing else.
- **Against:** who can use the admin side depends on who the password is forwarded to.
- **Revisit:** if the password goes out widely, put Cloudflare Access in front of the admin pages only, with a named email list, so Jamie and Casey stay public.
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
- **The admin side** accepts only a token from Okta's own password sign-in (not the demo IdP) whose `sub` is `morgan.hale@example.test`, a `directory-admins` member in `directory.json`. The same token answers approvals, because Morgan is in `it-support` too. It offers **Sign in as Morgan (password)** and goes to Okta's hosted sign-in page; the site never sees or handles the password.
- **Page copy:** "Real Okta sign-in. For Jamie and Casey the sign-in step is simulated: anyone can be them. Okta still issues and checks every token. The admin side needs Morgan's password, from Skylar."
- **Morgan's password** is Skylar's alone to set, store (1Password) and share. It never goes in a repo, a log, a prompt, a ticket, a PR or this plan, and Claude Code never reads it.

## Decisions this changes (each needs Skylar's sign-off)

1. **`docs/plan.md`, tier 3:** tier 3 is Skylar and invited reviewers behind Cloudflare Access. With this plan, the Okta sign-in for Jamie and Casey is public. The admin side is gated by Morgan's password alone, given to people Skylar chooses. Cloudflare Access is dropped for now. The paragraph "Why Okta personas aren't open to the public" gets rewritten: Jamie and Casey need no published password, and Morgan's is shared, not published, under policies that stop a holder from resetting or recovering it, and a lockout clears itself after 15 minutes.
2. **The admin persona:** Morgan Hale stays the helpdesk's `directory-admins` persona, with no Okta admin role, and **joins `it-support`** so Morgan can approve. Skylar's account is the Okta org administrator and nothing else.
3. **`okta-terraform`'s "Skylar sets synthetic users' passwords"** becomes: Jamie and Casey sign in publicly through the demo IdP; any password, for Morgan, Jamie or Casey, is set by Skylar alone in the admin console. (Done in `okta-terraform` #8 and #9.)
4. **A long-lived signing secret** for the demo IdP (above).
5. **Casey-filed resets:** Morgan approves them on the Okta path. Tier 2 (dev issuer, Casey and Theo) is unchanged. No seat is spent on Theo.
6. **The open dev-issuer decision** (`docs/identity-plan.md`): the dev issuer and Okta still share one Worker. This plan doesn't settle it, but the demo IdP is a third signer, so the same per-route scoping applies to it.

Unchanged: Claude Code never signs in to Okta, never answers the write gate, never applies Terraform, and never runs the acceptance checks below. Every one of them is Skylar's.

## Changes to other repos (Skylar routes)

- **`okta-terraform`:** the two groups, Morgan added to `it-support` in `group_members`, the IdP and the policies above, and a `CLAUDE.md` update. Claude Code writes the config and runs `tofu plan`; Skylar applies.
- **`identity-lifecycle-agent`:** its Okta is a stand-in (`src/idp.ts`), and nothing there signs in as Morgan. But Morgan's account is shared with that demo, and now it has a password and the password-only policies. Check the lifecycle demo doesn't expect Morgan to reach other apps or the Dashboard. The leavers are in neither new group, so the policies don't touch them.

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
| Sign in to the admin side as Morgan with the password | Allowed, password only, no second factor asked or offered |
| As Morgan, open the Dashboard or the Admin Console | Denied |
| As Morgan, try to enroll a factor or recover the account | Refused |
| After Skylar sets a temporary password for Morgan, Jamie or Casey, sign in with it | Asked to change it, then allowed |
| Ten wrong passwords for Morgan, then wait 15 minutes | Locked, then unlocked on its own |
| Use Jamie's or Casey's token on the admin side | Refused by the site |
| Casey files a reset; Morgan approves it | Runs, in that session's copy only |
| Morgan approves Morgan's own request | Refused (self-approval) |
| Skylar signs in to the Admin Console | Phishing-resistant factor required, never routed to the demo IdP |
| Skylar's account on the helpdesk site | Denied by the helpdesk app's catch-all |
| System Log | Shows each persona sign-in as IdP authentication from the visitor's IP |

## To confirm in the console

Checked against Okta's docs and the `okta/okta` 8.0.0 provider source on 2026-11-28. Nothing found makes the design impossible. These the docs don't settle:

- **Can a `PROVISIONED` (or `STAGED`) user link and sign in through an external IdP?** This decides A or B above. Test it first, with one persona.
- **Auto-link group filters** are Early Access: is the feature on, or can Skylar turn it on?
- **Password authenticator:** can the enrollment policy for the group set it to not allowed, or does the org need password-optional sign-in turned on?
- **Does a sign-in through the IdP prompt for authenticator enrollment** even when every authenticator is not allowed?
- ~~**Can a password policy deny change for one group** while Skylar can still set the password as an administrator?~~ **No, settled 2026-11-28.** The admin console sets only a temporary password, so the user is left `PASSWORD_EXPIRED`. With change denied, the next sign-in can't finish, and Okta answers `access_denied` ("The resource owner or authorization server denied the request"). Change is now allowed for both groups.
- **The free plan's rate limits** for `/authorize` and IdP sign-ins: read them off the org's Rate Limit dashboard, and set the site's cap below them.
- **Free plan limits on identity providers:** none are listed.
- **The free plan deactivates the org after 90 days with no sign-ins.** Public demo sign-ins should keep it alive; worth knowing.

Sources: Okta's [org defaults](https://developer.okta.com/docs/reference/org-defaults/), [routing rules](https://help.okta.com/oie/en-us/content/topics/security/configure-routing-rules.htm), [external OIDC IdP](https://developer.okta.com/docs/guides/add-an-external-idp/openidconnect/main/), [app sign-in policy rules](https://help.okta.com/oie/en-us/content/topics/identity-engine/policies/add-app-sign-on-policy-rule.htm), [global session policy rules](https://help.okta.com/oie/en-us/content/topics/identity-engine/policies/add-okta-sign-on-policy-rule.htm), [first-party app policies](https://help.okta.com/oie/en-us/content/topics/identity-engine/policies/modify-first-party-app-policies.htm), and the [create user API](https://developer.okta.com/docs/api/openapi/okta-management/management/tag/User/#tag/User/operation/createUser).

## Live test, 2026-11-28

- **What happened:** Skylar set a temporary password on Jamie and signed in. Okta answered `access_denied`.
- **Cause:** the admin console sets only a temporary password, which leaves the user `PASSWORD_EXPIRED`. The Terraform provider's `status` field reports these users as `ACTIVE`; `raw_status` in `tofu plan -refresh-only` shows the real value. The persona password rule denied change, so the sign-in couldn't finish.
- **Ruled out:** the authorization server's access rule, the app sign-in policy and the app assignment. A `tofu plan` showed no drift.
- **Fix:** Skylar decided Jamie and Casey may hold a password Skylar sets, so change is now allowed (`okta-terraform` #9, applied the same day). Reset, unlock and recovery stay denied. The Dashboard and Admin Console deny is unchanged.
- **Result:** Jamie and Casey both signed in with a temporary password and changed it. The demo IdP path (`idp=` set to the demo IdP) wasn't part of this test and still needs its own run.

## Order of work

1. Skylar signs this off (done, 2026-11-28).
2. `okta-terraform` PR: the two groups, Morgan in `it-support`, the IdP, the routing rule and the policies. `tofu plan` by Claude Code, apply by Skylar.
3. `helpdesk-agent` PR: Morgan into `it-support` and `directory-admins` in `directory.json`, with the tests, eval tickets and parity fixtures that change.
4. `helpdesk-agent` PR: the demo IdP routes, with unit tests against keys generated at test time (no Okta needed).
5. `helpdesk-agent` PR, split in two (2026-11-29):
   - **5a:** tier 3 Okta sign-in and the admin-side check (`web/src/okta-sign-in.ts`, `web/src/tier3.ts`, `/signin/`). Off until Skylar sets `OKTA_SIGN_IN_CLIENT_SECRET` (`docs/operator-checklist.md`, 1d).
   - **5b:** tickets in an Okta session: the agent's On-Behalf-Of token exchange with Okta, an Okta `SignIn`, and the gate's mixed-issuer test. Needs the agent app's client secret as a second Worker secret. Okta's access tokens live 5 minutes with no refresh, and an approval can wait 5 minutes, so 5b has to settle how a token outlives a pending approval. Planned in `docs/okta-5b-plan.md`.
6. Skylar runs the acceptance checks, then the deploy.
