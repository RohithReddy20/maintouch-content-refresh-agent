# Refresh desk: design plan, "Action Hub"

**Current revision** — [Editor workflow and responsive design](docs/design/desk-revision.md) updates the original brief below.

The review desk for Maintouch's content refresh agent, redesigned so it reads as a Maintouch product. It should look
like the Action Hub that maintouch.com describes: "Everything lands in one inbox, ranked by what it's worth. Open an
item to see why it matters, then approve or dismiss it."

Inputs:

- `docs/design/00-understanding.md`: what the product is, who it's for, and what comes first.
- `docs/design/research-skills.md`: the ranked rules, tagged [S#] below.
- `docs/design/research-products.md`: product anatomy and premium-vs-amateur notes, tagged [P#] below.
- `docs/design/references.md` and `design-refs/`: visual roles.

## 1. Structure before style

| Screen | First screenful answers | Then |
|---|---|---|
| **Inbox** (primary) | How many refreshes wait for me. For the open one: the page, one line on why, what changed, whether every claim is true, and what I can do now. | Each edit with its verdict. "Why this page" (signals, queries, AEO gap) folds away. |
| **AEO & priorities** | In how many AI answers we're named: "0 of 48". Who is named instead. | The prompt × engine pixel matrix, then the ranked refresh queue with its reasons. |
| **Brand & rules** | Rules waiting for my decision, and site problems a refresh can't fix. | The fact store, locks and banned claims, then settings. |
| **Runs & reliability** | Is anything broken right now. | Alerts, steps, spend, publications, manual triggers. |
| **Evals** | Does the agent meet the bar. Proof: 65 of 65 corruptions caught, and 2 of 5 pages pass. | Rounds, controls, regressions, running a suite. |

Nav order follows that job: Inbox, AEO & priorities, Brand & rules, Runs, Evals. Act first, then the reasons, then
the agent's knowledge, the machine and the proof.

## 2. Colour: six tokens, one meaning each

| Token | Value | Meaning, and nothing else |
|---|---|---|
| `--ink` | `#0A0A0A` | Text, rules, focus ring, secondary buttons. |
| `--paper` | canvas `#F6F6F6`, surface `#FFFFFF`, line `#E5E5E5` / `#D4D4D4`, text-2 `#5E5E5E` (6.0:1 on canvas), text-3 `#707070` (4.6:1), form borders `#8F8F8F` (3.2:1) | Structure. Maintouch's measured neutrals, with no cream. |
| `--signal` | `#FF6600`; text variant `#C2410C` (5.2:1) for the rare label | **Your move.** The primary action and anything awaiting your decision: the pending-edit marker, the inbox count, the agent's proposed words in a diff. Never decoration, never status. Button text on it is ink (6.7:1); white would be 2.9:1 and fail. |
| `--ok` | fill `#16A34A` (3.3:1, non-text), text `#166534` (6.4:1 even on its tint; `#15803D` failed at 4.47 in the axe check) | Verified, passed, approved, published, healthy. |
| `--review` | ring `#B7791F` (3.6:1), text `#8A5A00` (5.5:1 on its tint) | Needs a human look: a claim that needs review, a warning. Always drawn as a **hollow** square, so it never reads as orange. |
| `--bad` | fill `#DC2626` (4.8:1), text `#B91C1C` (6.5:1) | Ungrounded, blocked, failed, rejected. Red only ever means something is wrong. |

**Diffs follow Google Docs suggestion mode, not GitHub.** Removed text is struck through in text-2. Inserted text is
ink on a `--signal` tint (`#FFF1E8`) with a 2px signal underline. The proposed words are literally your move. After
approval the tint drops to neutral. Red and green stay free for meaning. The audience is content marketers, and
suggestion mode is the review grammar they already know [P].

**No dark mode in this pass.** The audience works in daylight on a desk tool, and I'd rather ship one excellent theme.
Tokens are named by role, so a dark theme is a token swap later.

## 3. Type: two faces, five sizes

- **Switzer**, Maintouch's own UI face, served by Fontshare at 400, 500 and 600. It has true tabular figures, so every number
  uses `font-variant-numeric: tabular-nums`, with no monospace face for numbers.
- **Gambarino** for display, served by Fontshare at 400. It is the closest free match to Maintouch's Perfectly Nineties: a
  compact, high-contrast serif with tight tracking. It is used only where a person reads a headline or a hero number.

Hashes and ids use the system `ui-monospace` stack. That is a utility, not a design face.

| Token | Size / line | Face | Use |
|---|---|---|---|
| `--t-meta` | 12 / 16 | Switzer 500, +0.01em | Labels, metadata, table headers. Sentence case; never caps. |
| `--t-ui` | 14 / 20 | Switzer 400 / 500 / 600 | Default UI. |
| `--t-read` | 16 / 26 | Switzer 400 | Diff text, quotes, prose under 68ch. Reviewers read sentences. |
| `--t-title` | 22 / 26 | Gambarino, −0.01em | Section titles and the hunk's section heading. |
| `--t-display` | 34 / 36 | Gambarino, −0.02em | Page title, the page under review, hero numbers ("0 of 48"). |

## 4. Shape, depth and press

- **Radius:**
  - `--r-0` is 0: rows, sections and table cells.
  - `--r-1` is 2px: buttons, inputs, chips and pixels (pixels get 1px).
  - `--r-2` is 4px: panels, cards, modals and toasts.

  That is Maintouch's near-square language. Nothing is pill-shaped except the live dot.
- **Depth, in three steps:**
  - `--z-0` is flat with a 1px line, for most surfaces.
  - `--z-1` is a line plus `0 1px 0 rgb(10 10 10 / .04)`, for hunk cards and the sticky decision bar.
  - `--z-2` is `0 12px 32px -12px rgb(10 10 10 / .28), 0 2px 6px rgb(10 10 10 / .06)`, for modal, toast and popover only.

  There are no gradient washes.
- **Press feel (keycap):**
  - Buttons carry a 1px darker bottom edge: `inset 0 -1px 0 rgb(0 0 0 / .14)`.
  - On `:active`, the edge collapses and the button moves `translateY(1px)` in 80ms. The press reads as physical
    without scaling text.
  - Hover only shifts the background one step. There is no lift.
  - Hit targets are at least 32px on desktop and 44px on touch.
- **Focus:** a 2px ink outline at a 2px offset on `:focus-visible`, everywhere. It is never removed and never orange.

## 5. Motion

| Token | Value | Use |
|---|---|---|
| `--ease-out` | `cubic-bezier(0.23, 1, 0.32, 1)` | Everything that enters. |
| `--ease-in-out` | `cubic-bezier(0.77, 0, 0.175, 1)` | Things that move on screen. |
| `--ease-success` | `linear()` spring, about 6% overshoot | Success only. |
| `--d-press` | 80ms | |
| `--d-exit` | 140ms | |
| `--d-enter` | 200ms | Toast, popover, disclosure content. |
| `--d-modal` | 240ms | |

**What animates.** Only `transform` and `opacity`:

- modal (opacity plus `scale(.97)`, from centre);
- toast (opacity plus `translateY(-16px)`, from the top edge, under the top bar, so it never covers the sticky decision bar);
- disclosure content (opacity plus `translateY(-4px)`; the height snaps);
- the pixel state change on success;
- the button press.

**What stays still:**

- route changes, queue selection and j/k movement, which happen hundreds of times a day;
- numbers, which never count up;
- skeletons, which are static blocks with a text label;
- the nav.

**Easing and timing:**

- Exits run at about 0.7× of the entrance.
- Bounce is reserved for success: approving an edit, and the one orchestrated moment, bulk approve. In bulk approve,
  the run's edit markers flip from signal to ok left to right with a 40ms stagger and a 6% overshoot.

**Reduced motion.** Under `prefers-reduced-motion: reduce`, every transform is dropped. Opacity fades stay at no more
than 120ms, so state changes still read as a change.

## 6. The signature: claim pixels

Verification is drawn as **pixels**. These are small squares, one per claim, taken from Maintouch's pixel and dither
motif (`design-refs/03`, `04`). This is the one memorable thing; everything around it stays quiet.

- **Hunk card.** One 10px square per claim, with a 2px gap.
  - Filled ok means verified, a hollow review ring means it needs review, and filled bad means ungrounded.
  - Hovering or focusing a pixel highlights its sentence in the diff and its row in the claim list.
- **Queue row.** One 6px strip per run, summarising its claims, next to the edit-status markers. Signal means awaiting
  you, ok means approved, and bad means rejected.
- **AEO matrix.** Each prompt × engine cell is three pixels, one per sample. Filled ok means the brand was named;
  hollow means it wasn't. "0 of 48" becomes a field of 48 hollow squares, so the gap is visible at a glance.
- **Evals.** 65 of 65 negative controls is a 65-pixel block, all ok. "2 of 5 pages pass" is five squares.
- **Corner marks.** One accent: small `+` registration marks frame the active review panel only
  (`design-refs/05`, and the corner squares on maintouch.com). They mean "this is what you're deciding on."

Every pixel group has `role="img"` and an `aria-label` with the counts, plus a visible numeric summary next to it.
Colour is never the only carrier: filled versus hollow carries state too.

## 7. Layout

**Desktop (≥ 1100px)**

```
┌ sidebar 232 ──────┬──────────────────────────────────────────────────────────────┐
│ ▦ Refresh desk    │ Inbox                               ● Live   GSC fixture replay │  52px bar
│ Maintouch      ▾  ├───────────────┬──────────────────────────────────────────────┤
│                   │ Queue 352     │ +                                          + │
│ Inbox        [5]  │ Awaiting 5 ▾  │ /blogs/profound-aeo-vs-alternatives  ↗        │
│ AEO & priorities  │ ▪ row         │ Profound AEO: Capabilities & Limits           │ Gambarino 34
│ Brand & rules     │ ▪ row         │ Refreshed because it slipped on 4 queries     │ one-line why
│ Runs              │ ▪ row         │ ■■■■■■■■■■■■■□□  13 verified · 2 need review   │ claim pixels
│ Evals             │               │ 1 of 4 edits can ship. 3 are blocked: …       │ verdict
│                   │               │ [Approve 1 edit] [Publish…]  [Reject run]     │ sticky bar
│                   │               │ ── 4 edits ──────────────────────────────────│
│                   │               │ hunk cards                                    │
│                   │               │ ▸ Why this page  ▸ Cost and run details       │ folded
└───────────────────┴───────────────┴──────────────────────────────────────────────┘
```

**Mobile (390px)**

- The top bar shows the workspace and the live dot.
- A bottom tab bar holds the five views: 56px plus the safe-area inset.
- The inbox shows the queue alone. Tapping a run opens the review full width with "Back to queue".
- The decision bar is sticky above the tab bar.
- The inbox does not auto-select on narrow screens.
- Tables become label and value stacks.
- There is no horizontal page scroll anywhere. Wide tables scroll inside their own container.

**Keyboard (revised after research)**

Approving a hunk is reversible on the server, and publishing is a separate step with its own confirmation. So the
review itself can be keyboard-fast [P: Agent Inbox, Linear; S: R2].

- On the queue, `j` and `k` (or the arrow keys) move the selection, and `Enter` opens.
- On a focused edit card, `a` approves, `e` edits and `r` rejects.
- In the reject form, `1` to `7` pick the reason and `Cmd+Enter` submits.
- After a decision, focus moves to the next undecided edit.
- `g` then `i`, `a`, `b`, `r` or `e` switches view.
- Shortcuts are off while typing, and each one is shown in its button's tooltip.
- Publish and rollback never get a key. Both are external, so each gets a confirmation that names the consequence.

## 8. Copy rules

- Sentence case everywhere.
- Buttons say what happens, and the toast repeats the verb:
  - "Approve 1 edit" gives the toast "1 edit approved";
  - "Publish to GitHub" gives the toast "Published".
- Numbers carry their unit and noun: "Priority 0.31 of 1", never a bare "0.31".
- Empty states tell you the next action. Errors say what broke and what to do, and never apologise.

## 9. Build list

**Foundation (lead, before agents start)**

- `styles/tokens.css` (rewritten; the old token names stay as aliases during migration, then come out),
  `styles/base.css` and `index.html` (Fontshare stylesheets).
- New `ui/PixelStrip.svelte` (the signature), `ui/PageHeader.svelte` and `ui/Disclosure.svelte`.
- `ui/*` restyled: Button (keycap press), Badge (square chips), Panel, Modal (motion), Segmented, Toasts (motion),
  Loading, EmptyState and ErrorNotice.
- Shell: `NavRail` becomes the sidebar with a pixel mark and an orange count; a new `TabBar` for mobile; `TopBar`
  (breadcrumb title and live status); and the `App` layout.

**Views (parallel agents, disjoint folders, every `data-testid` kept)**

- **V1, Inbox:**
  - queue row (pixel strip, labelled priority, plain verdict);
  - a decision-first review header with a sticky decision bar;
  - hunk card (suggestion-mode diff, claim pixels linked to sentences, verdict line, actions);
  - "Why this page" folded;
  - publish modal;
  - mobile list and detail.
- **V2, Brand & rules:** rules awaiting you first, site findings as decisions, then the fact store and settings.
- **V3, Runs:** a health sentence first, then alerts, timeline, spend, publications and triggers.
- **V4, AEO:** the hero "Named in 0 of 48", the pixel matrix, competitors, priorities with reasons, and the GSC source
  control.
- **V5, Evals:** pixel proof blocks, rounds, controls, regressions, and running a suite.

**Verification:**

- Screenshots of every screen at 1440 and 390.
- The e2e suite (15 tests, including the full clone flow).
- Zero console errors.
- Keyboard pass, reduced-motion pass, contrast check, and no horizontal overflow.

## 10. Review against the brief: what I changed after a first pass

The first pass had three problems:

1. **The cream canvas, serif and hairlines of the current UI.** These are exactly the first and third generic tells.
   They are replaced by Maintouch's measured neutral `#F6F6F6`. The serif stays only because the brand uses one, and
   it is limited to two sizes.
2. **GitHub red and green diffs.** Generic for this audience, and they would spend red and green on "removed" and
   "added" instead of "wrong" and "verified". Replaced by suggestion mode, with orange for the agent's proposal.
3. **Orange used as a general accent: links, active nav and focus.** That would make orange decoration. Now it means
   only "your move". Links are ink and underlined, the active nav is ink with a 2px bar, and focus is ink.

Rules adopted from research are listed in §11.

## 11. Research adopted (and where I overrode it)

| Decision | Source |
|---|---|
| No motion on selection, filters, keyboard moves or routes. No page-load choreography or list stagger. | S: R1, R9 |
| Approve is optimistic: the card flips within 100ms and reverts inline on 409/422. Edit-save, reject, publish and rollback wait for the server. | S: R2; P: premium #4 |
| Feedback lands on the card. Toasts are for run-level outcomes only ("3 edits approved, 2 blocked"). | S: R3 |
| State is never colour alone: filled vs hollow pixels, words next to colours, `<ins>`/`<del>` with strike and underline. | S: R4; P: premium #5 |
| Measured contrast: ink on orange, `#666` secondary, `#8F8F8F` form borders (3.2:1), green only as fill or with ≥ 5:1 text. | S: R5 |
| Focus is a 2px ink outline at a 2px offset, never animated. | S: R6 |
| Tabular figures, and no bare numbers ("Priority 0.31 of 1"). | S: R7; P: premium #2 |
| SSE never moves what the user is about to click. New runs wait behind a "2 new runs" control. `flip` runs at 200ms. | S: R8 |
| Press is `scale(.97)` over 150ms, and the keycap edge collapses. | S: R14 (I kept the keycap edge for tactility) |
| Reduced motion is gated per property, not killed globally. The press scale stays and loops stop. | S: R15 |
| Edit and reject happen inline in the card. Publish, rollback and reject-run use a dialog, which becomes a bottom sheet under 640px. | S: R16, R17; P: publish flow |
| Toasts enter from their edge over 240ms and exit over 160ms. Success dismisses after 5s, paused on hover, focus or a hidden tab. Errors are sticky. | S: R18 |
| Nothing shows for waits under 300ms, then a stepper in the button. Skeletons take the final shape. | S: R21; P: premium #7 |
| No ambient loops: the live dot is static. | S: R23 |
| The queue is ranked with a reason in words. Awaiting runs are grouped into Ready to approve, Needs a look and Blocked. | P: inbox queue row |
| The gate lists blockers first and folds what passed into one line. | P: premium #6 |
| Publish names the destination and what is included or excluded. The result persists on the run, and the toast only points to it. | P: publish and rollback |
| **Override: bounce on success.** The user's brief asks for it, while R25 prefers none. It stays to a 6% overshoot on the approve pixel and the capped bulk-approve stagger (≤ 5 items, 40ms). | brief vs R25 |
| **Override: Gambarino.** R20 restricts the display serif to one title per view. I also allow it for hero numbers and modal or empty titles, because the brand uses its serif that way on maintouch.com. | brand vs R20 |
