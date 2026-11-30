# Dependency review: demo-agent-governance (W4, wiki retrieval)

Status: **proposed in the W4 PR**. A git submodule, not an npm package.

| What | Value |
| --- | --- |
| Repo | `https://github.com/gayrobot/demo-agent-governance` (Skylar's own, MIT; its code started as a copy of this repo's `web/src` at `dc26b4e`) |
| Path | `vendor/demo-agent-governance` |
| Pinned commit | `57937e9e88f9968601769e3a235e23f4c453e2d4`, the same pin as `identity-lifecycle-agent` and `savory-wiki` |
| Used | `src/identity.ts`, type-only, in `web/src/wiki-source.ts` (`governanceGrants` takes a governance `DevIssuer`). Tests use its `DevIssuer` to mint grants and its `GrantVerifier` in the stubbed wiki |

## Why

The Savory Air wiki's `POST /api/retrieve` (`gayrobot/savory-wiki`, phase W4) accepts only a governance grant: `at+jwt`, ES256, `act.sub` = the agent, audience `savory-wiki`, scope `retrieve`, and a `ref` claim. This repo's own `identity.ts` names the ticket `ticket_id`, so its grants can't be verified by the wiki, and the wiki plan (decision 7) says the code comes from governance, never copied by hand.

**This is not the governance switch-over** that governance's README describes. The helpdesk's own identity, delegation and gate are unchanged. Only the wiki source uses governance, so for now the repo has two token implementations side by side. The switch-over stays its own PR.

## What was checked (2026-11-29)

- No runtime dependencies; platform APIs only (WebCrypto, `TextEncoder`). No `node:` import, no network and no wall clock in its `src/` (its `test/guards.test.ts` enforces this).
- `npm run check` in `web/` passes with it imported, including `build:worker`, which bundles it into the Worker (see "Live use" below).
- gitleaks over its history is clean.

## How it's contained

- Pinned to a commit; a bump is its own reviewed PR. Never edited from this repo.
- CI checks out with `submodules: true`. Clone with `--recurse-submodules` or run `git submodule update --init`. `web/test/toolchain.test.ts` fails with that hint if the folder is empty.

## Live use (decision W4-A, Skylar, 2026-11-29: option A)

Governance's `DevIssuer` keeps its signing key in memory unless it's given one. For the live wiki, it's given the W4-A key: a P-256 Worker secret that signs only `savory-wiki`/`retrieve` grants (`web/src/wiki-grant-key.ts`). That key is the one exception to CLAUDE.md's one-long-lived-key rule, and it's recorded there. The deployed Worker now imports governance's `identity.ts`, behind `WIKI_RETRIEVAL`, which is off by default.
