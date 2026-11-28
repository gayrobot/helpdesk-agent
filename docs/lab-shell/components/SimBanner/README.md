# SimBanner

The full-width amber strip that says the company is invented; it appears on every lab page, directly under the LabBar.

- Markup: `<div class="lab-sim-banner" role="note" aria-label="Simulation notice">` with a `lab-sim-banner__label` and one sentence.
- The sentence must say three things: what is invented, what is real (and that it holds only synthetic users), and that time is simulated.
- `sim` is reserved for this meaning. Don't reuse amber for warnings, highlights or brand.
- Not dismissible, and never hidden on small screens.
