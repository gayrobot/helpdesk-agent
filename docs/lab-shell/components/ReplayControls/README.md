# ReplayControls

The frame's bottom bar: previous, play and next, plus the run's steps as dots grouped by simulated day, with the current step lit.

- Markup: `footer.lab-replay` with `div.lab-replay__buttons` (three `button.lab-iconbtn`, the middle one `--primary`, each with an `aria-label`), `ol.lab-steps`, and `p.lab-replay__where`.
- Each `li` in `lab-steps` is one simulated day: a label, then `span.lab-dots` (decorative, `aria-hidden`) with one `i.lab-dot` per step. Give the busiest day `is-long` and the day holding the current step `aria-current="step"`.
- Dot states: past `lab-dot`, current `lab-dot--current`, future `lab-dot--future`, and `lab-dot--match` in the follow-one-tool view for steps involving the chosen tool.
- `lab-replay__where` repeats the position in words ("Step 11 of 18 · simulated time"). That's the accessible state; the dots are decoration.
- On a static site, previous and next can be links (`a.lab-iconbtn`) to the neighbouring step pages. Play is optional, and any auto-advance must stop under reduced motion.
