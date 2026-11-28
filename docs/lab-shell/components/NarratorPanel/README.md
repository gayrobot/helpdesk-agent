# NarratorPanel

The panel beside the workspace that tells a buyer, in plain sentences, what is happening at this step, what the agent is allowed to do here, and where things stand.

- Markup: `aside.lab-narrator` with, in order: `p.lab-narrator__step` (step number and simulated time), `h1.lab-narrator__title` (the page's only h1), one or two `p.lab-narrator__text`, then `lab-narrator__section` blocks, then `p.lab-narrator__foot` with links to the audit trail and evidence.
- "What the agent may do here" is a `dl.lab-rules` of three or four rows, written as actions and answers ("Remove an account" / "With approval"). Always include one "Never" row.
- The status list (`ul.lab-access`) names each system in the run with a coloured state phrase.
- Paragraphs: who owns the system, what the agent could or couldn't do and why, and what happens next. No tier numbers, no tool-call syntax. Those live in the tools and the audit trail.
- Width `narrator-width`. It wraps under the workspace on narrow screens.
