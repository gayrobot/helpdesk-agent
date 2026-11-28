# ToolPicker

A row of tabs, under the simulated banner, that switches the follow-one-tool view between the tools in a run.

- Markup: `div.lab-picker` with a `p.lab-label` ("Follow one tool") and `div.lab-picker__tabs` (`role="group"`, `aria-label`) holding `button.lab-picker__tab` elements. Each tab has an 18px tile and the tool's name.
- The selected tab has `aria-pressed="true"` and takes the frame's dark fill. That's the only place `chrome-bg` appears below the bar.
- The consumer handles the switch. On a static site, each tab can be a link to that tool's page, with `aria-current="page"` styled the same.
- List tools in the order they matter in the run, with the real system last.
