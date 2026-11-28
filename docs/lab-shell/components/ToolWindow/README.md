# ToolWindow

The frame every tool sits in on the workspace: a title bar with the tool's tile, its name, and its real or simulated tag, around the tool's own content.

- Markup: `<section class="lab-window" aria-labelledby="…">`, then `lab-window__bar` (tile, `h2.lab-window__title`, optional acting tag, then `lab-window__end` holding the real or simulated tag), then `lab-window__body`.
- Every window has exactly one of `lab-tag--sim` or `lab-tag--real`.
- `lab-window--active` outlines the windows involved in the current step. Use it on one or two windows per step, never all of them.
- `lab-window__note` is a grey strip under the bar for a statement about the view itself, such as whose screen it is or what the agent can't see.
- Titles read "Tool · view", for example "Ad platform · Users and access". Use a generic tool name, never a real product's, except the real system (Okta).
- Tiles: `lab-tile--identity`, `--servicedesk`, `--chat`, `--ads`, `--warehouse`. A new tool gets a new `tile-*` token, which must pass 4.5:1 under white.
- Put windows in `lab-workspace` (two columns). Add `lab-span-rows` to a window that needs height.
