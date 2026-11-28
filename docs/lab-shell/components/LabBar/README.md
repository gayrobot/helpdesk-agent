# LabBar

The lab's own top bar: where you are (lab, company, scenario, run) and the way out to the author's site.

- Markup: `<header class="lab-bar">` holding an `<ol class="lab-bar__crumbs">` and a `<nav class="lab-bar__nav">`.
- The first crumb is the `lab-mark` (LAB). The company crumb takes `lab-bar__company`, and the run crumb `lab-bar__run` (mono).
- Separators are generated and hidden from screen readers. Don't type slashes.
- One credit link, `lab-bar__credit`, in `chrome-accent`. It's the only accent in the bar.
- The consumer provides the crumb text and nav links. Keep nav to four items or fewer; it wraps under the crumbs on narrow screens.
- Never put a tool's colour, a status tag or a product name other than Savory Air in the bar.
