# ActivityList

A record's history as a short vertical list on a hairline rail: who did what, when, in simulated time.

- Markup: `ol.lab-activity` with an `aria-label`. Each `li` starts with a `<time>` (day and time) followed by one sentence.
- Three to six entries. Longer histories belong in the audit trail, linked from the narrator.
- Name the actor in every entry ("Opened by lifecycle-agent", "Teo Alvarez confirmed in chat").
