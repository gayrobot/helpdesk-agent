# ChatThread

A team chat window: a channel list and a thread where the agent asks a system's owner for help and the owner answers.

- Markup: inside a ToolWindow, `div.lab-chat` holding `ul.lab-chat__channels` (mark the open channel with `aria-current="true"`; section labels use `lab-chat__section`) and `div.lab-chat__thread`.
- Messages: `div.lab-msg` with a 30px `lab-avatar--agent` or `lab-avatar--person`, then the name (`lab-msg__who`), the AGENT badge for the agent, the time (`lab-msg__meta`; a person's team goes there too), and `lab-msg__text`.
- `lab-msg__note` sits under a message to explain why the lab sent it, for example a chase triggered by policy. `lab-chat__status` is for a waiting state ("No reply yet. Reminder due Thu 10 Dec").
- Day changes use `p.lab-divider`. The composer is always the read-only line "Replay is read-only".
- The agent writes only to a system's registered owner, by name, in a channel the owner uses.
