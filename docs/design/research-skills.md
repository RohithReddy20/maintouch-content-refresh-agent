# Skills research: motion, interaction and UI craft for the review desk

Research input for the UI redesign. It distills published agent skills into hard rules for this product: a dense,
desktop-first approval inbox that must also work at 390px. Nothing was installed. Every repo was shallow-cloned to a
scratch directory and the SKILL.md files plus their reference files were read in full or grepped for values.

Values marked "measured" were computed for this brief (WCAG relative-luminance formula against the brand hex values in
`00-understanding.md`). Values marked "inference" are mine, not a source's.

## Search log

`npx skills find "<query>"`, top hits with install counts at the time of the search (2026-12-04).

| Query | Top hits | Verdict |
|---|---|---|
| ui ux design | vercel-labs/agent-skills@web-design-guidelines (941.5K), designed-by-ai/skills@design-mobile-apps (1.8M), nextlevelbuilder/ui-ux-pro-max-skill@ui-ux-pro-max (489.6K), uxpilot-ai/frontend-design-skill@ui-design (239.9K) | Read Vercel's guidelines; the rest are generic generators |
| motion animation | heygen-com/hyperframes@hyperframes-animation (1M), emilkowalski/skills@review-animations (359.1K), @apple-design (353.5K), @animation-vocabulary (332K), @improve-animations (322.6K) | Read emilkowalski/skills; hyperframes is video |
| microinteractions | wondelai/skills@microinteractions (8.1K), pbakaus/impeccable@animate (81.7K), @delight (79.8K), wshobson/agents@interaction-design (18.1K), kylezantos/design-motion-principles (16K) | Read wondelai, impeccable, kylezantos |
| design system | arvindrk/extract-design-system (132.6K), wshobson/agents@tailwind-design-system (77.2K), nextlevelbuilder@design-system (65.5K) | Skipped: extraction or Tailwind tooling |
| data visualization dashboard | anthropics/skills@frontend-design (1.2M), phuryn/pm-skills@metrics-dashboard (3.4K), dylantarre/animation-principles@data-visualization (753) | Read dylantarre for chart timing |
| typography | jakubkrehel/skills@better-typography (50.4K), wondelai/skills@web-typography (10.6K), bencium@ui-typography (4.4K) | Read jakubkrehel |
| code review diff ui | uizze.sh@ui-taste (1.2M), mattpocock/skills@code-review (970.9K), bitwarden/android@reviewing-changes (116) | No skill covers diff-viewer UI; these review code, not design it |
| accessibility | addyosmani/web-quality-skills@accessibility (77.3K), jakubkrehel/skills@better-accessibility (43.3K), ibelick/ui-skills@fixing-accessibility (25.1K) | Read jakubkrehel; ibelick's repo HEAD is now a website without the SKILL.md |
| toast notification | dylantarre/animation-principles@notifications-toasts (708), uxcel-lab/product-skills@ux-notifications-and-toasts (159) | Read dylantarre |

Strongest for this product, in order: emilkowalski/skills (restraint and exact values), jakubkrehel/skills (exact
values plus WCAG thresholds), pbakaus/impeccable (its "Operate" mode is literally this product type), wondelai
microinteractions (feedback tiers, optimistic UI). kylezantos and lottiefiles mostly restate Emil or target
illustration and brand motion; useful mainly for their conflicts.

## Token set the rules assume

```css
--ease-out: cubic-bezier(0.23, 1, 0.32, 1);     /* all UI enters, exits, state changes */
--ease-in-out: cubic-bezier(0.77, 0, 0.175, 1); /* on-screen movement: FLIP reorders */
--ease-drawer: cubic-bezier(0.32, 0.72, 0, 1);  /* mobile bottom sheet */
--ease-moment: cubic-bezier(0.16, 1, 0.3, 1);   /* the one authored success moment */
--dur-press: 150ms; --dur-hover: 120ms; --dur-pop: 180ms; --dur-modal: 240ms;
--dur-sheet: 300ms; --dur-toast: 240ms; --dur-exit: 160ms; --dur-reorder: 200ms;
--focus-ring: #0A0A0A;
```

Svelte note: `svelte/easing` has no cubic-bezier helper. The closest built-ins are `quintOut` for `--ease-out` and
`expoOut` for `--ease-moment` (inference: easeOutQuint and easeOutExpo are the curves these beziers approximate).

## Ranked rules

1. **Give keyboard-driven and high-frequency actions zero animation: moving between runs or hunks, approving by key,
   switching run filters and views change state in 0ms, and `scrollIntoView` uses `behavior: "auto"`, never
   `"smooth"`.** [emilkowalski/skills: review-animations/STANDARDS.md, remove-animations/SKILL.md;
   kylezantos/design-motion-principles: SKILL.md]
   Applies here: `run-item` selection, hunk-to-hunk navigation and any a/e/r shortcuts, `run-filter-*`, `nav-<view>`.
   A reviewer clears dozens of hunks per session, so a 200ms transition becomes felt latency.

2. **Make approve optimistic (status flips within 100ms, request in the background, revert with an inline error on
   that card on 409/422), and keep edit-save, reject, publish, rollback and reject-run pessimistic (spinner in the
   button, wait for the server).** [wondelai/skills: microinteractions/references/feedback-patterns.md;
   pbakaus/impeccable: skill/reference/harden.md]
   Applies here: approve is reversible in `apps/api/src/feedback/review.ts`. Edit-save can return 422 with failed
   invariants, so keep the typed text and show the failed checks inline. Reject is terminal (a second reject is a 409)
   and writes a rule and an eval case. Publish creates a PR or a signed webhook. Never optimistic on `data-eligible="false"`.

3. **Put feedback on the element acted on, not in a toast: a hunk decision changes its own card (label, icon, border
   tint), and toasts are reserved for run-level outcomes, consolidated into one message per action.**
   [wondelai/skills: microinteractions/SKILL.md (Feedback), references/feedback-patterns.md (feedback tiers,
   "Consolidate")]
   Applies here: no toast per `hunk-approve`. Toasts only for publish, rollback, `bulk-approve` ("12 edits approved,
   2 blocked"), reject-run and lost SSE connection.

4. **Never carry state by color alone: every hunk, claim, run and AEO cell state shows a text label or icon next to
   its color, and diff insertions and deletions use `<ins>`/`<del>` with underline and strikethrough or a +/- gutter,
   not only a green or red tint.** [wondelai/skills: microinteractions/references/feedback-patterns.md (accessibility
   checklist); jakubkrehel/skills: better-motion/SKILL.md ("Motion is never the only feedback channel")]
   Applies here: `UnifiedDiff`/`ProofDiff`, `ClaimList` (supported or unsupported), `AeoCell` (mentioned or not),
   `Badge`, `StatusDot`.

5. **Hold text at 4.5:1 or more, large text at 3:1 and UI boundaries and icons at 3:1, which on this palette means
   ink labels on orange (6.74:1, never white at 2.94:1), a darker text orange near `#B84A00` (5.23:1 on white),
   secondary text at `#6B6B6B` on the `#F6F6F6` canvas (4.93:1; `#737373` gives 4.39:1 there), the success green as an
   icon only (3.22:1) and input borders at `#949494` or darker (3.03:1; `#E5E5E5` is 1.26:1).** [pbakaus/impeccable:
   skill/reference/craft-floor.md; jakubkrehel/skills: better-accessibility/SKILL.md, better-ui/SKILL.md;
   ratios measured]
   Applies here: primary buttons (`publish-confirm`, `bulk-approve`), orange links and markers, meta text in queue
   rows, the "Approved" label (ink text, green check), `reject-reason` select and `hunk-edit-text`.

6. **Draw focus as `:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px }` in ink `#0A0A0A`
   (19.8:1 on white, 18.3:1 on canvas), never in the bare brand orange (2.94:1 fails 3:1), never animated, and never
   `outline: none` without this replacement; use `:focus-within` on compound controls.**
   [jakubkrehel/skills: better-accessibility/focus-and-keyboard.md, better-accessibility/SKILL.md;
   vercel-labs/agent-skills: web-design-guidelines/references/command.md (Focus States)]
   Applies here: hunk action row, `run-item`, `aeo-cell` grid, `reject-reason`, `Segmented`. The ring sits 2px off an
   orange button, on canvas or white, so ink reads against all three.

7. **Set `font-variant-numeric: tabular-nums` on every number that changes or sits in a column (scores, counts,
   costs, tokens, percentages, deltas, list timestamps), format with `Intl.NumberFormat`, keep prose figures
   proportional, and never show a bare number without its unit or label.** [jakubkrehel/skills:
   better-typography/SKILL.md; emilkowalski/skills: ui-cheatsheet.md; vercel-labs/agent-skills: command.md
   (Typography, Locale)]
   Applies here: queue scores (today "0.31" unlabeled), `cost-ledger`, `aeo-matrix`, `rounds-table`,
   `bulk-result`, eval `DeltaText`. Check that Switzer ships `tnum` (inference); if not, fall back for figures only.

8. **Never let background data move what the user is about to click: SSE-arriving runs and re-sorts never shift the
   selected row or the buttons under the pointer, and when a list reorders by user action, siblings FLIP over 200ms
   `--ease-in-out` while the removed row leaves layout at once and fades in 160ms.** [emilkowalski/skills:
   fix-layout-shift/SKILL.md ("Mis-tap" severity), choreograph/SKILL.md ("An element that leaves must stop taking up
   space immediately")]
   Applies here: `RunQueue` on SSE (hold new runs behind a "2 new runs" control, inference), the queue after publish,
   `rule-item` accept/dismiss, `priority-row`. Always pass `duration: 200` to Svelte's `animate:flip`: its default is
   `Math.sqrt(distance) * 120`, so a 100px move takes 1200ms (read in svelte@5.60.2 `src/animate/index.js`).

9. **Load views straight into the task: no page-load choreography, no stagger on the queue, hunks, tables or the AEO
   matrix, and every element is clickable the moment it is visible.** [pbakaus/impeccable:
   skill/reference/operate.md ("No orchestrated page-load sequences"); emilkowalski/skills: choreograph/SKILL.md
   (Hard Rules 2 and 4); kylezantos/design-motion-principles: references/anti-checklist.md (stagger-spam)]
   Applies here: all five `view-*` roots. If one first-run moment ever staggers, use 30–40ms steps, at most 5 items
   and under 200ms total (lottiefiles micro cascade).

10. **Move things with `transform` and `opacity` only, cross-fade color properties for hover and state, list every
    transitioned property by name (never `transition: all`), and animate height only for a measured disclosure at
    200ms or less.** [emilkowalski/skills: animate/SKILL.md, animate/RECIPES.md (Accordion);
    vercel-labs/agent-skills: command.md (Animation); jakubkrehel/skills: better-motion/SKILL.md]
    Applies here: "why this page" and signals disclosure, the inline edit textarea and the reject form opening in a
    hunk card. Svelte's `slide` animates height, so cap it at 200ms or replace it.

11. **Ease every UI enter, exit and state change with `--ease-out` `cubic-bezier(0.23, 1, 0.32, 1)`, on-screen
    movement with `--ease-in-out` `cubic-bezier(0.77, 0, 0.175, 1)`, spinners and progress with `linear`, and never
    use `ease-in` on UI, exits included.** [emilkowalski/skills: review-animations/STANDARDS.md (Easing);
    jakubkrehel/skills: better-motion/SKILL.md ("Enters, exits and state changes take ease-out")]
    Applies here: `tokens.css` defines the four curves once. Today `Button.svelte`, `AeoCell.svelte` and
    `CompetitorPanel.svelte` use bare `ease`.

12. **Keep routine UI motion at 300ms or less: press 150ms, hover 120ms, popovers 150–200ms, the publish modal
    240ms, the mobile sheet 300ms, toasts 240ms.** [emilkowalski/skills: review-animations/STANDARDS.md (Duration);
    pbakaus/impeccable: skill/reference/operate.md (150–250ms); jakubkrehel/skills: better-motion/SKILL.md
    ("Duration follows size")]
    Applies here: the `600ms` background transitions in `RuleItem.svelte` and `EvalCaseRow.svelte` exceed the budget.
    Mobile may run about 0.8x these values (lottiefiles context-adaptation).

13. **Make exits shorter and smaller than enters: 65–75% of the enter duration (240ms in, 160ms out), opacity plus 8px
    or less of travel, everything leaving at once, never reverse-staggered.** [lottiefiles/motion-design-skill:
    reference/timing-easing-tables.md (Enter vs. Exit); jakubkrehel/skills: better-motion/SKILL.md;
    emilkowalski/skills: choreograph/SKILL.md (Step 5)]
    Applies here: toast dismiss, `publish-modal` close, reject popover close, a run leaving the queue.

14. **Give every pressable `:not(:disabled):active { transform: scale(0.97) }` over 150ms `--ease-out`, never scale a
    disabled control, and never scale on hover.** [emilkowalski/skills: emil-design-eng/SKILL.md ("Buttons must feel
    responsive"); lottiefiles/motion-design-skill: patterns/state-feedback.md (Corporate press 0.97);
    jakubkrehel/skills: better-motion/SKILL.md (disabled never scales)]
    Applies here: `hunk-approve`, `hunk-reject`, `hunk-edit-save`, `bulk-approve`, `publish-confirm`, `rollback`, and
    the shared `Button.svelte`.

15. **Under `prefers-reduced-motion: reduce`, drop translate, entrance scale, FLIP and stagger, keep opacity and color
    cross-fades at 150ms or less, keep the press scale, and stop every loop, instead of a global `0.01ms` kill.**
    [pbakaus/impeccable: skill/reference/audit.md (flags the global kill), skill/reference/animate.md;
    jakubkrehel/skills: better-motion/SKILL.md (press scale stays); emilkowalski/skills: review-animations/STANDARDS.md]
    Applies here: CSS via a media query on the tokens; Svelte transitions via `prefersReducedMotion.current` from
    `svelte/motion` (present in svelte@5.60.2) to zero the `y`/`x` params and `animate:flip` durations.

16. **Use a dialog only when the task needs interruption or protected focus: edit and reject-with-reason stay inline in
    the hunk card, while publish, rollback and reject-run use native `<dialog>` with `showModal()`, focus the least
    destructive button on open for rollback and reject-run, return focus to the trigger on close, and set
    `overscroll-behavior: contain`.** [pbakaus/impeccable: skill/reference/operate.md ("Modal as first thought"),
    craft-floor.md; jakubkrehel/skills: better-accessibility/focus-and-keyboard.md; vercel-labs/agent-skills:
    command.md (Touch)]
    Applies here: `publish-modal`, `rollback-confirm`, `reject-run-*`; `reject-reason`/`reject-note` live inside
    `hunk-card`.

17. **Scale anchored popovers from their trigger (`transform-origin` on the trigger's side, from `scale(0.97)` plus
    opacity), keep the publish modal centered (from `scale(0.98)` plus opacity in 240ms, out to `0.99` in 160ms,
    backdrop opacity in sync), turn it into a bottom sheet below 640px (`translateY(100%)` with `--ease-drawer` in
    300ms), and never start from `scale(0)`.** [emilkowalski/skills: emil-design-eng/SKILL.md ("Make popovers
    origin-aware"; modals exempt), animate/RECIPES.md (Modal, Drawer); jakubkrehel/skills: better-motion/SKILL.md
    ("Scale shrinks as the element grows")]
    Applies here: run filter and reject-reason menus, `publish-modal`, `excluded-drawer`. The 640px breakpoint is
    from impeccable adapt.md.

18. **Build toasts with CSS transitions, not keyframes: enter from the bottom edge (`translateY(100%)` plus opacity,
    240ms `--ease-out`), exit to the same edge in 160ms, auto-dismiss success after 5s with the timer paused on
    hover, focus and hidden tab, keep errors until dismissed, and announce success with `role="status"` and failures
    with `role="alert"`.** [emilkowalski/skills: emil-design-eng/SKILL.md (Sonner principles), animate/SKILL.md
    ("Exit the way it entered"); dylantarre/animation-principles: notifications-toasts/SKILL.md (3000–5000ms);
    wondelai/skills: microinteractions/references/feedback-patterns.md (critical persists); vercel-labs/agent-skills:
    command.md]
    Applies here: `Toasts.svelte` uses a `rise` keyframe today, which restarts on rapid pushes. `toast-link` (PR or
    delivery) must stay focusable before the timer fires.

19. **Keep every target at 24×24 CSS px or more (WCAG 2.5.8), 44×44 under `@media (pointer: coarse)`, 40px on desktop
    where density allows, grow hit areas with a pseudo-element rather than the visible box, and leave 12px between
    adjacent bordered controls.** [jakubkrehel/skills: better-accessibility/SKILL.md, better-layout/SKILL.md;
    pbakaus/impeccable: skill/reference/audit.md, adapt.md]
    Applies here: the hunk action row at 390px (approve, edit and reject must not be cut off), `aeo-cell`,
    `nav-<view>`, `toast` close, `reject-reason`.

20. **Set all UI, labels, buttons and data in Switzer on a fixed rem scale with a 1.125–1.2 ratio (UI text 13–14px,
    nothing under 12px, inputs 16px on coarse pointers), reserve the display serif for one page title per view, use
    unitless line-heights (headings 1.2–1.3, body and diff prose 1.5), track −0.01 to −0.02em at 24px and up and
    +0.05em on uppercase labels at 14px or less, and cap diff prose at 60–75ch.** [pbakaus/impeccable:
    skill/reference/operate.md (Typography; display fonts banned in UI); jakubkrehel/skills:
    better-typography/SKILL.md]
    Applies here: `hunk-card` text, queue rows, `PriorityTable`. VCR OSD Mono stays a small-marker accent, never a
    data column (impeccable craft-floor: "Monospace as a technical costume").

21. **Show nothing for waits under 300ms, a spinner inside the triggering button from 300ms to 1s, a skeleton with
    the final content's exact geometry past 1s, and real numbers for long jobs, labelled with the ellipsis character
    ("Publishing…"), never with fake progress.** [wondelai/skills: microinteractions/references/feedback-patterns.md
    (progress selection guide); emilkowalski/skills: remove-animations/SKILL.md, fix-layout-shift/SKILL.md;
    pbakaus/impeccable: skill/reference/operate.md; vercel-labs/agent-skills: command.md]
    Applies here: `publish-confirm`, `rollback-confirm`, first load of each `view-*`, `crawl-start`,
    `refresh-start`, `eval-run-start`.

22. **Give each empty and error state its own copy and next action (first use, filtered to nothing, inbox zero,
    source not connected, failed), and write errors as what failed, why if known and how to recover, with the HTTP
    status or delivery id behind a disclosure.** [pbakaus/impeccable: skill/reference/onboard.md (empty-state types),
    clarify.md (errors); wondelai/skills: microinteractions/references/feedback-patterns.md (progressive error
    disclosure)]
    Applies here: `EmptyState`, `ErrorNotice`, the inbox with nothing awaiting approval, AEO before `gsc-connect`,
    evals before the first run, `publish-result` when the webhook returns non-2xx.

23. **Run no ambient loops: the live connection indicator is static (color plus "Live" or "Reconnecting…"), skeleton
    shimmer, if kept, runs at 1.5s or slower and stops under reduced motion and on hidden tabs, and spinners spin only
    while a request is in flight.** [kylezantos/design-motion-principles: references/anti-checklist.md (pulsing
    indicators); pbakaus/impeccable: skill/reference/animate.md; vercel-labs/agent-skills: command.md (autoplay over
    5s needs pause); lottiefiles/motion-design-skill: patterns/state-feedback.md (skeleton 1500–2000ms)]
    Applies here: `ConnectionIndicator.svelte` (`pulse 1.2s infinite`), `Loading.svelte` (`shimmer 1.4s infinite`).

24. **Limit hover to color and background in 120ms or less, gated by `@media (hover: hover) and (pointer: fine)`,
    with no lift or scale, never moving the hovered element, and with every hover-revealed action also reachable by
    focus and on touch.** [emilkowalski/skills: review-animations/STANDARDS.md (Accessibility); jakubkrehel/skills:
    better-motion/SKILL.md (row hovers 150ms or less); pbakaus/impeccable: skill/reference/animate.md (Hover)]
    Applies here: `run-item`, `priority-row`, `aeo-cell` and `competitor-item`, both of which transition `transform`
    on hover today.

25. **Spend motion on one authored moment only, the rare publish success (and possibly inbox zero): 400–500ms on
    `--ease-moment` `cubic-bezier(0.16, 1, 0.3, 1)`, no bounce, never blocking the next action, built on the brand's
    pixel-dither motif.** [pbakaus/impeccable: skill/reference/animate.md (Timing and easing; "one authored moment"),
    craft-floor.md; emilkowalski/skills: review-animations/STANDARDS.md (rare moments can add delight);
    wondelai/skills: microinteractions/SKILL.md (signature moments never block)]
    Applies here: `publish-result`. UI easing (`--ease-out`, 300ms or less) and success easing (`--ease-moment`, up to
    500ms) are deliberately different tokens. The dither treatment is an inference from the brand.

## Conflicts between sources and how I resolved them

- **Exit easing.** lottiefiles, wondelai and dylantarre say exits accelerate (`ease-in`). Emil says never use
  `ease-in` on UI, and Jakub uses `ease-out` for exits too. I took ease-out: in this desk an exit is the answer to a
  click, and ease-in delays the first frames the user is watching.
- **Press scale.** Jakub prescribes exactly `0.96` over 150ms. Emil (`0.97`, range 0.95–0.98), lottiefiles Corporate
  (`0.97`) and wondelai (`0.97`) agree on `0.97`. I took 0.97 at Jakub's 150ms; on a 32px button the difference is
  about a third of a pixel.
- **Toast timing.** Emil documents Sonner at 400ms `ease` as a deliberate exception. dylantarre says 200–300ms with a
  bouncy `cubic-bezier(0.68, -0.55, 0.27, 1.55)`. Emil's own cohesion rule says a professional dashboard should be
  crisp and fast. I took 240ms `--ease-out` with no overshoot.
- **Modal entry scale and duration.** Emil's recipe uses `scale(0.96)` at 250ms. Jakub uses `0.98` at 350–450ms.
  lottiefiles uses 300–400ms. I took Jakub's 0.98, because a large surface scaled from 0.96 moves too much screen, and
  Emil's ~250ms, because kylezantos weights Emil first for SaaS dashboards.
- **Reduced motion.** kylezantos ships a global `0.01ms` reset. impeccable's audit flags exactly that reset as a
  defect. Emil, Jakub and lottiefiles all say fewer and gentler, not zero. I took per-property gating.
- **Focus ring motion.** lottiefiles animates the focus ring from 95% to 100% over 150ms. Focus moves by keyboard, and
  Emil never animates keyboard-initiated changes. The ring appears instantly.
- **Stagger.** Jakub staggers infrequent entrances 100ms apart, dylantarre cascades dashboards over 500–800ms, and
  lottiefiles allows up to 500ms. Emil, kylezantos and impeccable forbid stagger on lists seen many times a day. Every
  list here is seen many times a day, so none staggers.
- **Blur on enter.** Jakub's enter recipe adds `blur(4px)`. kylezantos flags blur-everywhere as slop, and lottiefiles
  puts `filter` in its "avoid" performance tier. No blur on entrances here.
- **Borders versus shadows.** Jakub and kylezantos replace depth borders with layered shadows. The measured brand
  uses 1px `#E5E5E5` borders, and Jakub keeps borders on dividers, table cells, selected states and inputs anyway. The
  brand wins (impeccable: "The brief wins").
- **Radii.** impeccable's codex floor says card radii 12–16px, and Jakub's concentric rule adds padding to the outer
  radius. The brand is 1–3px. I kept 2px everywhere and treat nested padded surfaces as separate surfaces (Jakub's own
  cutoff), so the concentric rule never inflates a corner.
- **Side stripes on diff hunks.** impeccable bans a colored bar down one side of a box. Diff viewers conventionally
  use one. Hunk status uses a full-border tint plus a label; insertions and deletions use a gutter column with +/-,
  which is a column, not a stripe on a box.
- **Opacity-only state changes.** lottiefiles says important state changes must never be opacity-only. Emil reduces
  frequent surfaces to opacity only. Jakub's rule settles it: the static cue (label, icon, color) carries the state,
  so the motion may be opacity only.
- **Hover scale.** lottiefiles lists button hover at 1.02–1.05 and cards at 1.01–1.02. Emil, kylezantos and Jakub
  remove it on utility UI. Removed.
- **Error feedback.** lottiefiles and wondelai prescribe a 300–500ms shake. A failed publish is a server outcome, not
  bad input, so it gets a persistent inline message and no shake.
- **Heading case.** Vercel's guidelines want Title Case on buttons and headings. Maintouch's own copy is sentence
  case. Brand wins.

## What to skip for this product

- **Sound.** wondelai's feedback-patterns rules out audio for any action that occurs more than 10 times a minute, and
  approving hunks is exactly that.
- **Springs and bounce.** Jakub fixes bounce at 0 anyway, and CSS has no practical spring. Bezier tokens cover every
  case here, so no motion library.
- **Shared-element transitions** (`layoutId`, FLIP between queue row and review pane). The queue and the review pane
  sit side by side on desktop, so nothing travels between them.
- **Gesture physics** (velocity dismissal, damping, drag snap points from Emil and Jakub). On 390px a close button and
  Esc are enough; every gesture would need a click and keyboard alternative anyway (Vercel).
- **Hold-to-confirm** (Emil's 2s clip-path). Rollback has a dialog with test ids; a 2s hold is slow for a keyboard user.
- **lottiefiles' "three motion layers", Disney principles, emotion maps, arcs and overshoot budgets.** They target
  illustration and brand video. An ops tool has no ambient layer.
- **Chart draw-in animations** (dylantarre: 400–600ms bar and line draws). Emil's remove-animations deletes motion on
  functional data unless it shows a real change the user caused.
- **Scroll reveals, page transitions, parallax, view transitions between routes.** All fail the frequency gate.
- **Progressive-reduction long loops** (wondelai: hide hints after N uses). Worth revisiting for shortcut hints later;
  not a launch rule.
- **Tooltip delay choreography** (instant after the first). Tooltips should be rare here; labels beat icons.

## Sources read

All repos were cloned with `--depth 1` to the session scratch directory. Paths are relative to each repo root.

- **emilkowalski/skills**: `ui-cheatsheet.md`, `performance-cheatsheet.md`, `skills/emil-design-eng/SKILL.md`,
  `skills/review-animations/STANDARDS.md`, `skills/remove-animations/SKILL.md`, `skills/choreograph/SKILL.md`,
  `skills/animate/RECIPES.md` (modal, drawer, toast, accordion); grepped `skills/animate/SKILL.md`,
  `skills/choreograph/RECIPES.md`, `skills/find-animation-opportunities/SKILL.md`, `skills/fix-layout-shift/SKILL.md`.
- **kylezantos/design-motion-principles**: `skills/design-motion-principles/SKILL.md`, `references/accessibility.md`,
  `references/jakub-krehel.md`, `references/audit-checklist.md`, `references/anti-checklist.md`,
  `references/creation-gotchas.md`, `references/performance.md`, `references/motion-cookbook.md` (sections 1–4 read,
  rest grepped).
- **lottiefiles/motion-design-skill**: `skills/motion-design/SKILL.md`, `patterns/state-feedback.md`,
  `director/context-adaptation.md`, `reference/timing-easing-tables.md`.
- **pbakaus/impeccable**: `skill/SKILL.src.md`, `skill/reference/animate.md`, `mode-operate.md`, `operate.md`,
  `foundations.md`, `craft-floor.md`, `onboard.md` (empty states), `clarify.md`, `harden.md` (edge cases); grepped
  `polish.md`, `layout.md`, `typeset.md`, `visualize.md`, `adapt.md`, `audit.md`.
- **wondelai/skills**: `microinteractions/SKILL.md`, `microinteractions/references/feedback-patterns.md`; grepped
  `references/rules-and-state.md`, `references/loops-modes.md`.
- **jakubkrehel/skills**: `skills/better-motion/SKILL.md`, `skills/better-typography/SKILL.md`,
  `skills/better-accessibility/focus-and-keyboard.md`; grepped `skills/better-accessibility/SKILL.md`,
  `skills/better-motion/enter-exit.md`, `skills/better-motion/layout-animation.md`, `skills/better-ui/SKILL.md`,
  `skills/better-ui/surfaces.md`, `skills/better-layout/SKILL.md`.
- **vercel-labs/agent-skills**: `skills/web-design-guidelines/SKILL.md`,
  `skills/web-design-guidelines/references/command.md`.
- **dylantarre/animation-principles**: `skills/07-by-ui-element/notifications-toasts/SKILL.md`; grepped
  `skills/01-by-domain/data-visualization/SKILL.md`.
- **ibelick/ui-skills**: cloned, but HEAD holds the website and design-md catalogue, not the `fixing-accessibility`
  SKILL.md, so nothing from it is cited.
- **Local checks for the "Applies here" lines**: `apps/web/src/**` (existing transitions, keyframes and loops),
  `apps/api/src/feedback/review.ts` (which hunk actions are reversible), `docs/m3-contracts.md` (test ids),
  `node_modules/.pnpm/svelte@5.60.2/.../svelte/src/animate/index.js` and `src/motion/index.js`.
- **Not read**: dannyjpwilliams/ui-sound-design-skill (sound does not fit, see above).
