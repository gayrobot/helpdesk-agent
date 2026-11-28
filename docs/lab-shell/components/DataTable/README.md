# DataTable

The dense table a tool shows its records in: user lists, audit and system logs, request queues.

- Markup: `div.lab-table-wrap` (scrolls sideways on narrow screens) around `table.lab-table` with `<th scope="col">` headers.
- Cell helpers: `lab-time` (mono, muted, no wrap) for timestamps, `lab-data` (mono) for event names, logins and keys, and `lab-sub` for a second line under a name.
- Row states: `tr.is-pending` for a change under way and `tr.is-done` for one that just completed. Use one or two per table so the eye lands on the row that matters this step.
- State words use `lab-state--done`, `--pending` or `--real` (success in the real system's log).
- No vertical rules, no zebra stripes. First and last columns sit flush with the window padding.
