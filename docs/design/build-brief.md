# Build brief for view agents (redesign pass)

Read first, in this order:

1. `DESIGN_PLAN.md` at the repo root: the direction, the six colour tokens, type, shape, motion, the pixel signature
   and layout.
2. `docs/design/research-skills.md`, the ranked rules R1–R25. Obey them; R1–R10 especially.
3. `docs/design/research-products.md`, for screen anatomy and "premium vs amateur". It may still be in progress. If it
   is missing, work from the plan and the lead will message you when it lands.
4. `docs/m3-contracts.md`. Its ownership model, stack rules and every listed `data-testid` still apply.
5. `apps/web/src/styles/tokens.css`, `base.css`, and `apps/web/src/lib/ui/*` (new: `PixelStrip`, `PageHeader`,
   `Disclosure`, and `lib/motion.ts`).

## Ownership (disjoint; never edit outside your folder)

| Agent | Owns |
|---|---|
| V1 Inbox | `apps/web/src/views/inbox/**` (plus `src/lib/diff.ts` if needed) |
| V2 Brand & rules | `apps/web/src/views/brand/**` |
| V3 Runs & reliability | `apps/web/src/views/runs/**` |
| V4 AEO & priorities | `apps/web/src/views/aeo/**` |
| V5 Evals | `apps/web/src/views/evals/**` |
| Lead | everything else: tokens, base, `lib/ui/*`, `lib/shell/*`, `lib/motion.ts`, `App.svelte`, router, api, e2e |

If you need something in a lead-owned file (a new primitive, a token, a router change), don't edit it. Build a local
helper in your folder, or put the request in your final report.

## Hard rules

- **Tokens only.** No raw hex, rgb or px font sizes in components.
  - Use `--signal`, `--ok`/`--ok-fill`, `--review`/`--review-ring`, `--bad`/`--bad-fill`, `--ink`, `--text-2`,
    `--text-3`, `--surface`, `--canvas`, `--wash`, `--line`, `--line-strong` and `--line-input`.
  - Use the type tokens `--t-meta`, `--t-ui`, `--t-read`, `--t-title` and `--t-display`.
  - Use the spacing tokens `--s-*` and the radii `--r-1`/`--r-2`.
  - Migrate off the legacy names (`--act`, `--hair`, `--graphite`, `--warn`, `--card`, `--t-sm`, …) in every file you
    touch. They are aliases that will be deleted.
- **One meaning per colour.**
  - Orange (`--signal`) means "your move" only: the primary action, things awaiting the user's decision, and the
    agent's proposed words.
  - Green means verified, passed or approved. Ochre means needs review and is drawn hollow. Red means
    wrong, blocked or failed.
  - Never use a colour as decoration, and never carry state by colour alone. Pair it with a word, or filled versus
    hollow.
- **Type.**
  - Switzer everywhere, with numbers in tabular figures (the `.num` class).
  - Gambarino (`.display` 34 or `.title` 22) only for the view's page title, the page under review, hero numbers,
    modal titles and empty-state titles. Never on table headers, panel titles or body text.
  - Section headings are Switzer 600 at 16px (h2) or 14px (h3).
  - Sentence case everywhere. No caps labels, no letter-spaced eyebrows, and no `→` or `·`-joined meta strings
    used as decoration.
  - `ui-monospace` (`.mono`) only for hashes, ids and code.
- **Shape.**
  - Panels and cards use `--r-2` (4px); controls and chips use `--r-1` (2px). Nothing rounder, and no pills.
  - Separate with 1px `--line` rules. Don't wrap every block in an identical card.
- **Numbers carry their noun or unit:** "Priority 0.31 of 1", "13 of 15 claims verified". Never a bare "0.31".
- **Motion.**
  - Only `transform` and `opacity` animate. Use the `lib/motion.ts` helpers (`rise`, `sink`, `reveal`, `pop`).
  - No motion on selection, filters, keyboard movement, route changes or page load. No stagger on lists.
  - Hover changes colour or background only, at `--d-hover`, inside `@media (hover: hover) and (pointer: fine)`.
  - `animate:flip` always takes `{ duration: 200 }`.
  - Remove any existing `transition: all`, bare `ease`, hover `transform`, infinite loops and the 600ms transitions.
- **Signature.** Use `$lib/ui/PixelStrip.svelte` wherever a count of verifications, samples, cases or hunks is shown
  as state (see `DESIGN_PLAN.md` §6). It renders `role="img"` with an `aria-label`. Always keep a visible numeric
  summary beside it.
- **Page frame.** Each view opens with `$lib/ui/PageHeader.svelte` (Gambarino title, a one-line lede, actions). The
  inbox is the exception: its page title is the run under review.
- **Layout.**
  - Content is left-aligned.
  - Desktop view padding is `--s-7` (32px) at 1440, `--s-6` below 1280 and `--s-4` at ≤899px.
  - Readable text caps at `--measure`.
  - **No horizontal page scroll at 390px.** Wide tables go inside `.table-scroll`, or collapse to label/value stacks
    below 600px.
  - Touch targets are at least 44px under `@media (pointer: coarse)`.
- **Accessibility.**
  - svelte-check `--fail-on-warnings` must stay at 0, including a11y.
  - Every input is labelled, and every interactive element is a real `<button>` or `<a>`.
  - Focus uses the global ink ring. Don't override `outline`.
- **Copy.**
  - Buttons say what happens, and the result repeats the verb ("Approve 1 edit" gives "1 edit approved").
  - Empty states give the next action. Errors say what broke and how to fix it, and never apologise.
- **Keep:**
  - every `data-testid` in `docs/m3-contracts.md` §"Stable test ids", with the same element semantics (a button stays
    a button, a `<select>` stays a `<select>`) and the same `data-*` attributes;
  - all real-API behaviour (no fixtures);
  - every existing unit test passing. Update a test only when its expectation was about markup you deliberately
    changed, and say so in your report.

## Shared dev resources

- An API is already running at `http://localhost:3001` and Vite at `:5173`. Don't start or stop them.
- For your own preview, run `pnpm --filter @maintouch/web exec vite --port <unique port> --bypass-lock`, with ports
  V1 5181, V2 5182, V3 5183, V4 5184 and V5 5185. Kill it when you're done.
- Screenshot with `agent-browser --session <you> …` (set the viewport to 1440×900, then 390×844).
- **The seeded maintouch.com workspace is read-only.** Never click approve, reject, publish, accept, dismiss, save
  settings, run evals or start a crawl or refresh against it.
- To exercise a mutation, create a disposable clone with `pnpm --filter @maintouch/api run e2e:workspace -- create`,
  open it with `#/<view>?ws=<cloneId>` (the workspace rides in the *hash* query; `/?ws=…#/inbox` is ignored and
  silently falls back to the seeded workspace), and delete it afterwards with `… -- delete <id>`.

## Definition of done (put this checklist in your final report)

- [ ] `pnpm --filter @maintouch/web run typecheck` passes with 0 errors and 0 warnings.
- [ ] `pnpm --filter @maintouch/web run test` passes.
- [ ] Screenshots at 1440 and 390 reviewed by you. No horizontal overflow at 390: `document.documentElement.scrollWidth === 390`.
- [ ] No legacy tokens, raw colours or `transition: all` left in your folder (`grep`).
- [ ] Every contract `data-testid` is still present.
- [ ] A short list of what you changed and why, citing plan sections and rule ids (DESIGN_PLAN §x, R#, P#).
