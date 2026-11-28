# StatusPill

The state of a record inside a tool (a ticket, a request) as a rounded pill, and the matching plain-text state colours for lists.

- `lab-pill--done`: Approved, Resolved, Done. The lab re-read the system and the change held.
- `lab-pill--owner`: Confirmed by owner. Use it whenever the lab could not re-check the change itself. It uses the amber family because the lab is taking a person's word, and the label must say so.
- `lab-state--done` and `lab-state--pending` colour short state text in narrator lists and table cells. Always pair the colour with words.
- States are adjectives or past participles, never verbs.
