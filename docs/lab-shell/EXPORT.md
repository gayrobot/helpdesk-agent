# Lab shell in this repo

Lab shell is the design system for the Savory Air lab: this helpdesk demo and the identity lifecycle demo. It was designed as a claude.ai Design System artifact. This folder is an export of that artifact, taken on 2026-11-28 (artifact version `1795806916-fcbd`).

## What is where

| Path | What it is |
|---|---|
| `docs/lab-shell/README.md` | The system's own rules: principles, colour, type, layout, accessibility. Read this first. |
| `docs/lab-shell/tokens.json` | The source of every colour, size and type style, each with a usage note. |
| `docs/lab-shell/components/*/README.md` | One page of rules per component. |
| `docs/lab-shell/components/*/preview.html` | Reference markup for each component. Not served. They load fonts from Google Fonts, which the site's security policy forbids, so copy the markup, never the `<head>`. |
| `web/public/lab/tokens.css` | Served. Generated from `tokens.json`: custom properties only. Don't edit by hand. |
| `web/public/lab/components.css` | Served. The artifact's `components/bundle.css`, unchanged. Don't edit by hand. |
| `web/public/style.css` | Served. This site's own layer on top: page layout, forms, and the classes the page scripts create. |

Every page loads `/lab/tokens.css`, then `/lab/components.css`, then `/style.css`.

## How this site uses it

- A `.lab-window` is one of Savory Air's tools (tile, title, SIMULATED tag). A `.card` is the lab's own voice: explanation, tool calls, the audit trail.
- The page scripts (`ask/ask.js`, `demo/app.js`) find elements by id and create a few classes (`call`, `result-row`, `result`, `hash`, `altered`, `persona`, `match`, `mismatch`). `style.css` styles those. Keep the ids when changing markup.
- No inline styles or scripts: the security policy allows same-origin files only.

## Where this site departs from the system, and why

1. **Fonts fall back to the system font.** The system asks for IBM Plex Sans, IBM Plex Mono and Inter, self-hosted. No font files are in the repo yet, so the stacks in `tokens.css` fall through to `system-ui` and `ui-monospace`. Adding them needs the font files (all SIL OFL) with their licence, `@font-face` rules, and `font-src 'self'` in `web/public/_headers`.
2. **One colour is not from the tokens.** `--hd-refused` in `style.css`. The system has colours for simulated, real, acting now and done, and none for refused or denied. It is 6.6:1 on white.
3. **Live buttons.** The system draws `lab-btn` for replays, where buttons are disabled. `style.css` adds the pointer and hover for buttons a visitor can press.
4. **The banner sentence.** The SimBanner rule asks for three things: what is invented, what is real, and that time is simulated. Time is not simulated here, so the banner says the first two and "don't enter real details".
5. **Light only.** The system has one theme. The earlier stylesheet followed the visitor's dark mode setting; this one does not.
6. **The approval window** carries the acting-now outline without an "Acting now" tag, because a person is being waited on, not the agent.

Items 2, 3 and 4 are gaps in the system itself. Fix them in the artifact, then export again.

## Updating

Change the design in the artifact, export, and replace `tokens.json`, the component folders, `web/public/lab/components.css` and `web/public/lab/tokens.css` together. `tokens.css` holds, in order: a `:root, [data-theme="light"]` block with each colour token, then a `:root` block with spacing, radius and size tokens and one `--font-<key>` per family. Every `var(--…)` in `components.css` and `style.css` must resolve to a property in `tokens.css` (or to `--hd-refused`).

This copy is the only one for now. If the lifecycle demo needs the same files, move them to a small shared repository and pin it from both, the way `demo-agent-governance` is shared. Don't copy them by hand between repos.
