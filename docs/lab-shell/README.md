# Lab shell

The visual system for lab.damiano.dev: a quiet frame around Savory Air, a fictional company, whose tools look like the work software people already use. It exists to show a buyer that agent systems can work inside an environment like theirs. damiano.dev sells Skylar; the lab shows the work.

This system is separate from Spec Sheet, the identity of damiano.dev. Nothing carries over on purpose: no rail, no monogram, no magenta, no Jost.

## Principles

1. **Real versus simulated is never in doubt.** Every page has the amber SIMULATED COMPANY banner, and every tool window carries its own tag: amber `SIMULATED` or teal `REAL ORG`. Amber (`sim`) means invented, and nothing else in the lab is amber.
2. **The frame stays quiet; the tools do the talking.** The lab's own parts (top bar, replay controls) are one dark colour (`chrome-bg`) with one lit accent (`chrome-accent`). Everything a visitor should study sits in white tool windows on a grey desk (`workspace`).
3. **Tools look like work software, not like a particular product.** Generic patterns people recognise (a service desk ticket, a chat channel, an admin user list, an audit log) with a two-letter tile, never a real logo, wordmark or copied layout. Okta is the one real system and is shown as data in the lab's own table, not in a copy of Okta's interface.
4. **Show the systems working together.** A step screen shows two to four windows at once and outlines the ones involved in this step (`active`). A visitor should see the hand-off: the agent asks in chat, the request lands in the service desk, the change shows up in the system's own log.
5. **Plain words beside the evidence.** The narrator panel says what happened and why in sentences a buyer can repeat. The tools hold the evidence: exact changes, receipts, timestamps.

## Content fundamentals

- **Voice:** plain, specific and calm. Name the person, the system and the change: "Marcus approves the change the agent prepared", not "Approval workflow completed".
- **People and agent:** people by first and last name with their team ("Teo Alvarez, Operations"). The agent is always `lifecycle-agent` and always carries the AGENT badge, in chat and in the service desk.
- **States are adjectives:** Approved, Resolved, Confirmed by owner, Removed by code. A state the lab could not re-check says so ("Confirmed by owner", never "Verified").
- **Time is simulated and says so:** steps carry the simulated day and time ("Step 11 of 18 · Mon 7 Dec, 10:39"). The banner explains that days replay in minutes.
- **Exact changes in mono:** `deactivate_account(system: "ad-platform", account: "p.raman")`. Logins, ticket keys, receipts and event names are mono too.
- **Personas use reserved domains** (`example.test`), so nothing on the page can be a real address.

## Visual foundations

**Colour.** Four groups, each with one job:

| Group | Tokens | Job |
|---|---|---|
| Frame | `chrome-bg`, `chrome-raise`, `chrome-line`, `chrome-text`, `chrome-text-muted`, `chrome-text-faint`, `chrome-accent`, `step-dot` | The lab's own parts only |
| Status | `sim`, `on-sim`, `sim-soft`, `sim-soft-ink`, `real-soft`, `real-ink`, `active`, `done-soft`, `done-ink` | Simulated, real, acting now, done |
| Desk and windows | `workspace`, `panel`, `window`, `window-bar`, `line`, `line-soft`, `line-faint`, `ink`, `ink-2`, `muted` | Where the evidence sits |
| Tool identity | `tile-*`, `chat-sidebar*`, `agent-*`, `person-*` | Lets each tool read as its own app |

Status colours differ in lightness as well as hue: amber is light, teal is mid, active blue is dark. The words in each tag carry the meaning too.

**Type.** Two voices. The frame and narrator speak in **IBM Plex Sans** (`shell`) with **IBM Plex Mono** (`mono`) for labels, tags and data: an instrument, not a product. Inside the windows, **Inter** (`tool`) at 13px, because that is what most work software looks like. Uppercase only for mono labels and tags.

**Layout.** A full-height app: lab bar, simulated banner, then a row with the workspace (a two-column grid of windows, `space-16` apart, `space-20` padding) and the narrator panel (`narrator-width`, wraps under the workspace on narrow screens), then the replay controls. A window that needs height (a chat thread) spans two rows with `lab-span-rows`. Under 52rem the grid goes to one column.

**Shape.** Windows `radius-window` (10px), inner boxes and buttons `radius-box`, tags `radius-tag`, state pills `radius-pill`. Borders are 1px. No shadows, gradients or glow; the acting-now outline (`active-outline`, offset the same) is the only emphasis.

**Motion.** None in the frame. Colour transitions of 120ms on links and picker tabs, off under `prefers-reduced-motion`. A future auto-play must step between screens, not animate inside them, and must stop under reduced motion.

## Iconography

Inline stroke icons on a 24px grid, 2px stroke, round caps and joins, `currentColor`; used only in the frame (previous, play, next). Each tool is a 22px tile with two white initials (ID, SD, CH, AD, WH) on its `tile-*` colour: never a product logo. People and the agent get 30px initial avatars.

## Accessibility

- Text pairs are 4.5:1 or better, with ratios listed in each token's usage note. `muted` is 4.9:1 on `workspace`, so body copy never sits on the desk.
- Two edges are deliberately faint: window borders (`line` on `workspace`, 1.2:1), where the white fill separates the window, and frame button borders (`chrome-line`, 1.7:1), where the high-contrast icon is the control. Check that this holds if you add a control that has no fill or icon.
- Status is never colour alone: every tag and pill has words.
- Real `<button>`s for replay controls and picker tabs (`aria-pressed`), `<a href>` for links, one `h1` per screen (the narrator title), and each tool window is a `<section>` labelled by its title.
- Focus ring: `active-outline` in `active` on light grounds, `chrome-accent` in the frame.

## Building with it

The lab ships as a static site with plain CSS, so the components are CSS classes, not scripts. Load `tokens.css`, then `components/bundle.css`, and write the markup shown in each component's preview. Class prefix `lab-`.

Fonts: the previews load IBM Plex Sans, IBM Plex Mono and Inter from Google Fonts. All three are SIL OFL; production must self-host them, since the lab allows self-hosted assets only.

## Questions for Skylar

- Should the lab get a dark theme, or stay light-first like the work tools it imitates?
- Does the author credit stay as "Built by Skylar Damiano ↗" in the bar, or move to the footer once the consultancy has a name?
