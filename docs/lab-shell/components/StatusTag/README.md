# StatusTag

Small mono tags on a tool window's title bar that say whether the system is real or simulated and whether it is involved in this step; plus the AGENT badge that marks anything the agent wrote.

- `lab-tag lab-tag--sim`: on every simulated tool window, at the right end of the title bar (`lab-window__end`).
- `lab-tag lab-tag--real`: on the real system's window only (today: Okta). Text "Real org".
- `lab-tag lab-tag--acting`: "Acting now" or "Next", right after the window title, on the windows outlined with `lab-window--active`.
- `lab-agent-badge`: after the agent's name in chat, and after `lifecycle-agent` in a service desk field.
- Tags are text first. Never show a coloured dot or icon on its own.
