# ApprovalPanel

A service desk record the agent opened, with the approval box that shows who has to say yes, the exact change, and the signed receipt.

- Record header: `lab-record__head` with `lab-key` (ticket key) and a StatusPill, then `h3.lab-record__title`, then `dl.lab-fields` (Requested by, System, Rule applied).
- Approval box: `lab-approval` with `lab-approval__who` (a named person and their role in that system), `lab-approval__label`, the exact change in `code.lab-change`, then `lab-approval__actions`.
- In a replay the buttons are real `<button disabled>`s showing the outcome: the chosen one filled (`lab-btn--approve`), the other secondary.
- The receipt line gives time, receipt id (mono) and "valid once". Never show a receipt without the exact change above it.
- "Rule applied" is in plain words ("Reversible change: needs the administrator's approval"), not a tier number. The tier can sit in a tooltip or the audit trail.
