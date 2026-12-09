# Product research: review desks, diff review, AI visibility and evals

Researched 2026-12-04 from vendor docs, changelogs, design-system docs and design writing. The goal was specifics:
screen anatomy, keys, copy, states, timings and color rules. Where a detail comes from a third-party teardown rather
than the vendor, it is marked **(teardown)**. Where vendor docs are silent (row heights, most animation timings), this
says so instead of guessing. Nothing here was checked inside a logged-in product.

## What was studied and why

| Product | Category | Informs |
|---|---|---|
| GitHub pull request review | diff review, merge gate, revert | hunk card, gate, publish, rollback |
| Graphite | PR inbox and review | queue sections, review keys |
| Linear (Inbox, Triage, Diffs, undo) | triage, agent-era review | queue order, rules queue, keyboard, undo |
| Superhuman | speed-first inbox | latency budget, teaching shortcuts |
| Sentry | issue triage | ranking, conditional dismiss, detail order |
| Vercel (deployments, Instant Rollback, Geist) | deploy ops | publish and rollback, status, type, states |
| Profound, Peec AI | AI visibility | AEO matrix, drill-down to answers |
| Ahrefs, Semrush | site audit, rank tracking | severity, change-since-last-run columns |
| Braintrust, Langfuse | evals, annotation | evals screen, one-at-a-time review |
| LangChain Agent Inbox | human-in-the-loop | action vocabulary |
| Adjacent craft: Stripe, Raycast, Google Docs | dashboard, launcher, prose suggestions | copy, toasts, empty states, action panel, prose diffs |

## GitHub pull request review

- **Files changed anatomy.** The PR header holds a progress bar of files viewed. The file tree sits beside the diff.
  Each file header carries a **Viewed** checkbox on the right. Ticking it collapses the file, and the mark is removed
  if the file changes later ([docs](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/reviewing-changes-in-pull-requests/reviewing-proposed-changes-in-a-pull-request)).
  Review is batched: **Start a review** keeps comments pending and visible only to you, then **Review changes** →
  summary → **Comment / Approve / Request changes** → **Submit review**.
- **Suggestions.** **Commit suggestion** applies one. **Add suggestion to batch** → **Commit suggestions** applies
  several as one commit, with every suggester as co-author
  ([docs](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/reviewing-changes-in-pull-requests/incorporating-feedback-in-your-pull-request)).
- **Keys.** `T` focuses "Filter changed files" and `Cmd+Shift+Enter` submits a comment. In notifications, `E` marks
  done and `Shift+U` marks unread ([docs](https://docs.github.com/en/get-started/accessibility/keyboard-shortcuts)).
- **New Files changed page** (preview June 2025, default from January 2026). Comments are minimized by default and
  `i` toggles them. Draft comments survive a refresh. Pending comments are listed in the submit panel before you
  submit. Looser line spacing is the default, with a "Compact line height" opt-out. The tree marks files that have
  comments or failing checks
  ([changelog](https://blog.github.com/changelog/2025-06-26-improved-pull-request-files-changed-experience-now-in-public-preview/),
  [default](https://github.blog/changelog/2026-01-22-improved-pull-request-files-changed-page-on-by-default/)).
- **Prose "rich diff".** Removed text is struck through on red and added text sits on green. A hidden link change
  shows in a tooltip as `href: old -> new`. Complex diffs fall back to source
  ([docs](https://docs.github.com/en/repositories/working-with-files/using-files/working-with-non-code-files)).
- **Merge box as a gate.** Checks are grouped by status, failing first and alphabetical inside each group
  ([changelog](https://blog.github.com/changelog/2024-12-03-improved-pull-request-merge-experience-now-in-public-preview/)).
  The November 2026 overview puts a "compact readiness summary" at the top, showing "the same information in less
  than half the space" in three steps: explore signals, address what's blocking, check readiness
  ([changelog](https://blog.github.com/changelog/2026-11-05-new-pull-request-overview-page-in-public-preview/)).
  Failed *optional* checks no longer make a mergeable PR look blocked
  ([changelog](https://github.blog/changelog/2026-11-19-improvements-on-the-pull-request-overview-in-public-preview)).
- **Revert is a new change, not an erase.** **Revert** on a merged PR opens a new PR that reverts the merge commit
  ([docs](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/reverting-a-pull-request)).
- **Primer color and labels.** accent is links, selection and focus; success is primary buttons and good states;
  attention is warnings and in-progress work such as queued PRs; danger is errors. An emphasis background always
  pairs with `fgColor-onEmphasis` ([color](https://primer.style/product/getting-started/foundations/color-usage)).
  StateLabel always pairs an icon with a word ([StateLabel](https://primer.style/product/components/state-label)).
- **Primer saving.** Don't mix explicit and automatic saving in one form. Keep save buttons enabled. Avoid toasts on
  github.com (accessibility). Use an InlineMessage when the change is off-screen and a Banner after a redirect. Give
  risky changes an undo after saving, like "Revert" after a merge
  ([saving](https://primer.style/product/ui-patterns/saving)).
- **Primer degraded states.** If the primary content fails, show an error page. If a secondary part fails, render
  without it. Critical errors get a warning banner above the nav plus in-context messages, about five messages per
  page at most. Never show an empty state for content the user created, because it reads as data loss. Never remove
  a core control like "Request changes" ([degraded](https://primer.style/product/ui-patterns/degraded-experiences)).
- **Primer tables.** Right-align numbers. One column is always sorted. Row actions go in a last, headerless column,
  with at most one pulled out of the menu ([DataTable](https://primer.style/product/components/data-table)).

## Graphite

- **Inbox.** Six default sections, in order: Needs your review, Approved, Returned to you, Merging and recently
  merged, Drafts, Waiting for review. Sections are custom filters that you can reorder and share as a link ("Share
  filters"). `Cmd+K` runs a fuzzy search ([docs](https://graphite.com/docs/use-pr-inbox.md)).
- **PR page.** Stack, then Description, then Discussion. Status, review status (including whether the AI reviewer
  found issues), Checks and Reviewers sit top right. `F` toggles the file tree
  ([docs](https://graphite.com/docs/pr-page-overview.md)).
- **Review.** "Add to review" batches a comment and adds to the count on **Finish review**. The chords are `R C`
  comment, `R N` request changes, `R A` approve and `R Y` quick-approve with no comment
  ([docs](https://graphite.com/docs/review-proposed-changes)).

## Linear

- **Inbox.** Priority and Other tabs. `G I` opens it. `J/K` move, `U` toggles read, `H` snoozes (natural language,
  e.g. "next quarter"), `Backspace` deletes and `Shift+Backspace` deletes all read. A notification opens in an inbox
  view where you can act without leaving ([docs](https://linear.app/docs/inbox)).
- **Triage.** Accept `1` (optional comment) moves the issue to the team's default status. Decline `2` moves it to
  Canceled, with an optional comment on why. Duplicate is `3`. Snooze `H` lasts until a chosen time *or new
  activity*, whichever comes first. A team can require a priority before an issue leaves triage
  ([docs](https://linear.app/docs/triage)).
- **AI suggestions under human control.** Suggestions sit under the issue title. You "accept, decline, or view more
  information about why a suggestion was made before making a decision". Each property type can be shown,
  auto-applied or hidden ([docs](https://linear.app/docs/triage-intelligence)).
- **Selection and undo.** Highlight and selection are separate states. `X` adds the highlighted row, `Shift+arrows`
  extend the range and `Cmd+A` takes the filtered list ([docs](https://linear.app/docs/select-issues.md)). `Cmd+Z`
  undoes almost any change, batch edits included, and "will make sure to take you back to the page where you created
  the operation and, in list views, select all of the associated issues" ([changelog](https://linear.app/changelog/undo-actions)).
- **Diffs, May 2026.** The Reviews tab "sorts reviews by what's closest to shipping". Guided review puts the core
  change first, explains each section ("what the change is, then its consequences") and separates glue code. "Agent
  changes update the diff in real-time" ([changelog](https://linear.app/changelog/2026-05-27-linear-diffs)). The method
  in [Reviewing code in the agent era](https://linear.app/blog/reviewing-code-in-the-agent-era): understand *why*,
  scroll the whole diff once for scope, then review in guided chunks. Line-level bug-finding is "mostly covered by
  agents", so the human judges fit and whether the change solves the real problem.
- **Redesign.** Themes moved from HSL to LCH, and 98 variables became 3 inputs (base, accent, contrast). They cut the
  blue chrome and used an "inverted L" of sidebar and header. Inter Display for headings, Inter elsewhere. Sizes are
  not published ([post](https://linear.app/now/how-we-redesigned-the-linear-ui)).

## Superhuman

- **Latency budget.** "Every interaction should be faster than 100ms", with under 50ms "whenever possible". This comes
  from a local database, prefetching and prerendering likely threads, and "minimal animations". Every action has a
  shortcut, and `Cmd+K` shows each command's key so people learn it
  ([blog](https://blog.superhuman.com/superhuman-is-built-for-speed/)).
- **(teardown)** After you archive, focus moves to the next message. An "Archived" toast offers Undo on `Z` for
  about 5 s. Rows slide up over 150ms ease-out, the palette opens over 200ms, and list text is 14px
  ([Blake Crosley](https://blakecrosley.com/guides/design/superhuman); the author's numbers).

## Sentry

- **States and dismissal.** New (first 7 days), Ongoing, Escalating, Regressed, Archived, Resolved. Archive defaults
  to **until escalating**, and the other options are forever, for a set time, or until N events or N users. Resolve
  offers the next release, the current release or a commit ([docs](https://docs.sentry.io/product/issues/states-triage/)).
  Dismissal is conditional and comes back on its own.
- **Ranking.** The default sort is **Recommended** ("likely need for attention"). The alternatives are Last Seen, Age,
  Trends, Events and Users. Rows show the level as a colored square, and hovering the title shows the latest trace
  ([docs](https://docs.sentry.io/product/issues/)).
- **Detail order.** Header (message, events, users), then actions (assign, priority, resolve or archive), filters,
  trend, the "Recommended" event, highlights, stack trace and breadcrumbs. A sidebar holds first and last seen,
  activity and similar issues ([docs](https://docs.sentry.io/product/issues/issue-details/)).

## Vercel

- **Instant Rollback.** Start from the Production Deployment tile or a row's `⋮` menu. A dialog shows current
  production beside the eligible targets, then **Continue**. A verify step lists the domains that will move, says
  environment variables won't change, and warns that external APIs, databases and CMSes are not rolled back. Then
  **Confirm Rollback** and a success state. Afterwards, the tile highlights the rolled-back commits and automatic
  domain assignment turns off, so new pushes don't go live. **Manage** undoes it. One rollback runs at a time (409
  otherwise) ([docs](https://vercel.com/docs/instant-rollback)).
- **Deployments.** Filters for Branch, Date Range, Environment and Status, and a row overflow menu
  ([docs](https://vercel.com/docs/deployments/managing-deployments)). Status dot states are QUEUED, BUILDING, READY,
  ERROR, CANCELED and DELETED, with an optional label ([Geist](https://vercel.com/geist/status-dot)).
- **Geist.** Each color scale has 10 steps: 100–300 backgrounds (default, hover, active), 400–600 borders, 700–800
  high-contrast fills, 900 secondary text, 1000 primary text ([colors](https://vercel.com/geist/colors)). For type,
  `label-14` is the common menu style, `label-13` is the secondary line with tabular figures, `copy-14` is the
  multi-line default, and `label-13-mono` pairs with `label-14` ([typography](https://vercel.com/geist/typography)).
- **Interface guidelines** ([vercel.com/design/guidelines](https://vercel.com/design/guidelines)).
  - Hit targets are at least 24px (44px on mobile), and mobile inputs are at least 16px.
  - "Don't pre-disable submit." A loading button keeps its label.
  - Spinners wait 150–300ms before showing and then stay at least 300–500ms. Skeletons "mirror final content exactly".
    Loading copy ends with "…".
  - Updates are optimistic, then roll back or offer Undo. A destructive action needs a confirm or an Undo window.
  - Numbers use `tabular-nums` and a non-breaking space before the unit. Never `transition: all`.
  - "All states designed": empty, sparse, dense and error. "Every screen offers a next step or recovery path."
  - Labels are specific ("Save API Key", not "Continue"). Vercel uses Title Case on buttons; this project uses
    sentence case.

## AI visibility: Profound and Peec AI

- **Profound metrics** ([about](https://docs.tryprofound.com/answer-engine-insights/about)). Visibility score is
  responses that mention the brand ÷ responses that mention any brand. Share of voice is its share of all mentions.
  Average position 1 means it is usually named first. Other tabs: Citations, Sentiment, FactCheck (accuracy, claims).
- **Profound layout** ([interpret](https://docs.tryprofound.com/answer-engine-insights/interpret)).
  - Filter bar: date, "Prev. Period", Topics, Platforms, Tags, Regions, Competitors, "Save view", "Export".
  - Heat maps let you choose **Value** (% or rank), **Rows** and **Columns**. Darker means higher, with a Matrix/Table
    toggle. Expanding a topic lists its prompts, and a prompt opens Prompt Analysis.
  - Quadrants: Strongholds, Needs attention, Cited Not Visible, Visible Not Cited. Also Biggest Spikes and Drops.
  - A chart point offers **View executions** (the raw answers) or **Investigate**.
- **Peec AI** ([dashboard](https://docs.peec.ai/understanding-your-dashboard)).
  - Filters, in order: Competitor, Date range (default 7 days, compared with the previous equal span), Tags (AND/OR),
    Models, Country, Topics, with saved sets.
  - Overview: a daily Visibility % chart for the brand plus the top 6 competitors, then Brands (Visibility, SoV,
    Sentiment, Position), Sources, Links and Chats.
  - On a prompt page, competitors outside the top 7 still show their real rank ("#36").
  - The prompts table offers 15 configurable columns. Data refreshes daily ([quickstart](https://docs.peec.ai/quickstart-guide)).
- **Takeaway.** Both products are dashboards first. Trust comes from the one-click path from a number to the actual
  answers behind it.

## SEO suites: Ahrefs and Semrush

- **Ahrefs Site Audit.** Errors are red, Warnings yellow and Notices blue. Only errors move the Health Score
  (error-free internal URLs ÷ all × 100), banded Weak 0–30, Fair 31–70, Good 71–90 and Excellent 91–100
  ([help](https://help.ahrefs.com/en/articles/1424673-what-is-health-score-and-how-is-it-calculated-in-ahrefs-site-audit)).
  Top issues are ranked by the number of URLs affected. Change, Added, New, Removed and Missing columns appear only
  after a second crawl. "View affected URLs" drills down, and the `?` beside an issue explains why it matters and how
  to fix it ([academy](https://ahrefs.com/academy/how-to-use-ahrefs/site-audit/sa-overview)).
- **Semrush Position Tracking.** One column per competitor and one row per keyword, with tags, SERP features and
  intent. A metric selector switches between Positions, Estimated Traffic, Visibility and All, and row height can be
  normal or compact. Visibility % is CTR-based: 0% means no top-100 rankings and 100% means #1 everywhere. The graph
  shows 5 of up to 20 competitors, and an unranked keyword counts as position 100. AI Overviews are found through the
  SERP-features filter ([KB](https://www.semrush.com/kb/549-position-tracking-overview)).

## Evals: Braintrust and Langfuse

- **Braintrust** ([compare](https://docs.braintrust.dev/evaluate/compare-experiments.md)). The baseline is set with
  "Set as baseline", or defaults to the latest experiment on the same branch. Score headers count regressions and
  improvements, and clicking "X regressions" filters to those rows, which are colored green or red. A "Comparison
  grade" of **Improvement, Regression, Tradeoff or Tie** also weighs latency, cost and errors. "Order by regressions"
  is a column option. Diff modes are Base → Comparison, Comparison → Base and Expected → Output, and a row opens a
  character-level diff. Views: Errors, Scorer errors, Unreviewed, Assigned to me. Rows are Compact or Tall
  ([interpret](https://docs.braintrust.dev/guides/evals/interpret)).
- **Langfuse annotation queues** ([docs](https://langfuse.com/docs/evaluation/evaluation-methods/annotation-queues)).
  One item at a time, and **Complete + next** saves and moves on. `→/←` change items, `↑/↓` change fields, `1–9`
  pick an option and `Cmd+Enter` completes and advances. `?` opens the cheat sheet. Shortcuts are off while typing.

## LangChain Agent Inbox

Each paused agent action is one card. The header is the action name and the description is Markdown. The reviewer
has four possible responses: **accept, edit, respond, ignore**. Each item says which ones it allows (`allow_accept`,
`allow_edit`…) ([repo](https://github.com/langchain-ai/agent-inbox), archived). That is the hunk card's vocabulary,
and per-item permissions match eligibility.

## Adjacent craft: Stripe, Raycast, Google Docs, motion

- **Stripe badges.** Neutral, Info, Positive, Negative, Warning ("needs immediate action, optional to resolve") and
  Urgent ("strong requirement to resolve"). Warning and Urgent differ in whether you are blocked
  ([Badge](https://docs.stripe.com/stripe-apps/components/badge.md?app-sdk-version=9)).
- **Stripe toast vs banner.** A toast only follows a user action, sits at the bottom, has at most 30 characters
  (under four words) and dismisses itself. A banner persists, needs an action to close and sits above the content
  it concerns ([pattern](https://docs.stripe.com/stripe-apps/patterns/communicating-state.md)).
- **Stripe empty states** ([pattern](https://docs.stripe.com/stripe-apps/patterns/empty-state.md)).
  - The title says what's missing, with a full stop: "No successful payments."
  - The description is under 14 words, in active voice: "Payments appear here after your first sale."
  - The action matches the title: "No customers yet." → "Add customer", not "Get started".
  - Filtered to nothing: "No customers match your filters." plus Clear filters, never a create-first CTA.
  - Render loading → error → empty → content. A section-level empty state is a dashed 1px box with a regular-weight
    title.
- **Stripe loading** ([pattern](https://docs.stripe.com/stripe-apps/patterns/loading.md)). The spinner delay is
  200–300ms for most fetches, 0 for known-slow work and 100ms for view transitions. Keep the tab bar visible while a
  tab loads. A `pending` button blocks double submits. The spacing scale is 2/4/8/16/24/32/48
  ([style](https://docs.stripe.com/stripe-apps/style)). The side-by-side view is the default, and a blocking "FocusView"
  is only for start-to-finish tasks ([design](https://docs.stripe.com/stripe-apps/design)).
- **Raycast.** `Enter` runs the primary action and `Cmd+Enter` the secondary. `Cmd+K` lists every action under
  "Search for actions…", with shortcuts right-aligned and destructive actions red and last
  ([manual](https://manual.raycast.com/action-panel)). An **Animated** toast for work in progress turns into
  **Success** or **Failure** in place and can carry undo or "copy error"
  ([toast](https://developers.raycast.com/api-reference/feedback/toast)).
- **Google Docs suggestions.** Insertions appear "in a new color" and deletions are "crossed out". Each suggestion
  has Accept and Reject. "Review suggested edits" previews the document with or without the changes and offers
  Accept all / Reject all ([help](https://support.google.com/docs/answer/6033474)). Non-developers already know this
  convention.
- **Motion** ([Emil Kowalski](https://emilkowal.ski/ui/great-animations)). "Usually shorter than 300ms", with ease-out.
  "Never animate keyboard initiated actions". Animate only `transform` and `opacity`, keep motion interruptible and
  offer a reduced-motion variant.

## Synthesis for the Action Hub

Five patterns recur. The queue is ranked and says why (Sentry "Recommended", Linear "closest to shipping", Maintouch's
"ranked by what it's worth"). Detail opens on the decision. Gates show blockers first. Reversible actions are instant
and undoable, while external ones get a confirm that names the consequences. Every number leads to its evidence.

### Inbox queue row

```
●  /blogs/ai-seo-tools-2026                                     2h
   4 edits · 1 needs review · 0 blocked
   Clicks −38% in 28 days · missing from 3 of 8 AI answers
```

1. **Status icon plus page path.** What the item is. A path is shorter and more exact than a title.
2. **Decision load.** The edit count and verdict summary tell the reviewer how long it will take and how risky it is.
3. **Why it's worth it.** In words with units, never a bare score: the one or two signals that drove the rank.
4. **Age,** muted and right-aligned.

The list sorts by worth. Inside "awaiting approval", group rows like Graphite's sections: **Ready to approve** (every
claim verified, gate passed), **Needs a look**, **Blocked**. The existing `run-filter-*` tabs stay. Rows are two or
three lines at 14/13px. The selected row gets a left bar and a wash, not a heavy card.

### Run review (detail)

```
┌ sticky header ───────────────────────────────────────────────────────────┐
│ /blogs/ai-seo-tools-2026  ↗                     [Reject run]  [Publish…] │
│ Why: clicks −38% in 28 days; missing from 3 of 8 AI answers   Details ▸  │
│ 3 of 5 edits decided · 1 blocked                                          │
└───────────────────────────────────────────────────────────────────────────┘
 Gate  1 blocker: ungrounded claim in edit 2 (jump)        6 checks passed ▸
 [Edit 1 card] [Edit 2 card] … [Edit 5 card]
 Approve 3 eligible edits                      (bulk, shows what it skips)
 ▸ Why this page: signals, priority breakdown, judge rubric
 ▸ Run history: steps, cost
```

The order follows `00-understanding.md`: identity, then a one-line why, then progress and the primary actions (sticky,
so they never fall off a phone), then blockers only, then the edits, then evidence and history on demand. When nothing
blocks, the gate collapses to one line: "Gate passed · 6 checks · judge 4.2 of 5".

### Hunk card

```
Edit 2 of 5 · Pricing comparison · Update stats              Medium risk
──────────────────────────────────────────────────────────────────────────
Maintouch tracks ~~4~~ 5 engines¹, including Google AI Overviews².
──────────────────────────────────────────────────────────────────────────
¹ ✓ Verified      "tracks 5 engines"  /platform/ai-visibility  "…snippet…"
² ! Needs review  weak support        /blogs/x                 "…snippet…"
Why the agent made this edit (one line)                      Source view ▸
──────────────────────────────────────────────────────────────────────────
[Approve  A]   [Edit  E]   [Reject  R]                          Pending
```

Top to bottom: identity (section, change type, risk), the change as a prose diff, each new claim numbered to its place
in the text with verdict, source and snippet, the rationale, then actions next to the content they act on. Diff color: green and red already mean verified and ungrounded here. Draw insertions as ink on a neutral tint with an
underline and deletions as faint strikethrough, the Google Docs convention, so status colors mean only claim and gate
status. Reject opens inline, not in a modal: seven reasons picked with `1–7`, an optional note, and **Reject edit** on
`Cmd+Enter`. After any decision, focus moves to the next undecided edit.

### Publish and rollback

1. **Publish…** stays clickable. If edits are still pending, the sheet says so ("2 edits pending. Only approved
   edits will ship.") instead of showing a disabled button.
2. A focused sheet offers the target (GitHub PR or webhook) and names the destination: repo and branch, or URL.
3. The preview shows the rendered file diff, "3 edits included, 2 excluded", and an idempotency line: "Publishing
   again with the same edits won't open a second PR."
4. The confirm button names the act (**Open pull request**, **Send to webhook**). It goes pending, then shows success
   or failure in place.
5. The result persists on the run as a publication row with the PR link plus commit SHA, or the delivery id. A toast
   only points to it.
6. **Roll back** starts from that row. Its confirm says what will happen: a revert PR or a rollback delivery to the
   named target, restoring a dated version. It appears as a new event, and the original publication is kept.

### Brand and rules

```
Proposed rule · from your rejection                                     2d
"Don't claim integrations that aren't listed on /integrations."
Edit 3 on /blogs/x · reason: unverified claim            Show the edit ▸
[Accept  1]  [Dismiss  2]
```

The rule text comes first because it is what's being decided. Next comes its provenance, Linear's "why a suggestion
was made". The actions are last; they are optimistic, offer Undo and auto-advance. Below the queue: facts
(searchable, each with its source URL), locked copy, banned claims, then "Site issues the agent won't fix", ordered by
severity with plain how-to-fix text (the Ahrefs `?`).

### AEO and priorities

```
Mentioned in 9 of 24 prompt–engine pairs · Data: Fixture replay ▾
                              ChatGPT   Claude   Gemini   Competitors named
best ai seo tools for saas    ●●○ 2/3   ○○○ 0/3  ●●● 3/3  ahrefs, semrush
```

- **Cells.** Mention stability is an ordinal from 0 to 3, so use discrete pips plus the numeral, not a heat gradient.
  A cell opens a drawer with the three actual answers: brand mention highlighted, cited URLs, cost (Profound "View
  executions").
- **Rows.** The prompt text on one line, truncated, with the competitors named at the end.
- **Priorities.** A ranked table below: page, reason in words, signals with units, action.
- **GSC toggle.** A visible, labeled segmented control that also shows token health, because data provenance changes
  how far every number can be trusted.

### Runs and reliability

Health is one line when healthy ("Worker live · last crawl 3h ago · no alerts"), otherwise one banner per alert with
the problem, its impact and the fix. The runs table shows a status dot plus word, page, trigger, started, duration, and
cost right-aligned in tabular numerals with 2 decimals. A row opens the step timeline with durations, retries and error
text, like a build log. The cost ledger with totals follows, then publications and deliveries.

### Evals

The header grades the latest round against its baseline: Improvement, Regression, Tradeoff or Tie (Braintrust). The
rounds table shows per-metric deltas with clickable counts ("2 regressions"). Negative controls read Held or Leaked,
leaks first. Each regression case links to the rejection that created it. Suites run with the judge toggle and show
progress inline.

### Keyboard map, one vocabulary everywhere

| Keys | Action | Borrowed from |
|---|---|---|
| `g i` / `g b` / `g a` / `g r` / `g e` | Go to Inbox / Brand / AEO / Runs / Evals | Linear |
| `j` / `k`, `Enter`, `Esc` | Move, open, back | Linear, Superhuman |
| `a` / `e` / `r` | Approve / edit / reject | Agent Inbox vocabulary |
| `1–7` | Pick a reject reason | Langfuse, Linear Triage |
| `Shift+A` | Approve all eligible edits | Graphite `R Y` |
| `x`, `Cmd+Enter`, `Cmd+Z` | Select, submit, undo | Linear |
| `?` | Shortcut sheet | Stripe, Langfuse |

Shortcuts are off while typing. Show each one in its button's tooltip and in a `Cmd+K` list (Superhuman, Raycast).

## 10 things that separate premium from amateur

1. **The decision is in the first screenful.** At 1280×800 the first edit's diff and its claim verdicts are visible
   without scrolling. "Why this page" is one line plus a disclosure.
2. **No bare numbers.** Every figure has a label, a unit and a comparison ("Clicks −38% in 28 days", not "0.31").
   Tabular numerals, right-aligned in tables, with consistent decimals.
3. **The keyboard covers a whole review.** You can open, decide every edit, give a reason and publish without the
   mouse, and each button's tooltip shows its key.
4. **Reversible actions answer within 100ms and offer Undo.** Approve, reject and rule-accept update optimistically
   and offer `Cmd+Z` or an Undo toast. Only external or irreversible acts (publish, rollback) get a confirm, and it
   lists the consequences.
5. **Status is icon + word + color, from one semantic palette.** Green, amber and red never mean anything else, and
   diff marks don't borrow them.
6. **Gates list blockers first and collapse the rest.** "1 blocker · 6 checks passed" names the cause and links to
   the edit that causes it.
7. **Every state is designed and worded.** Loading (spinner delayed 200–300ms, skeleton in the final shape), empty
   ("No runs waiting." plus when new ones arrive), filtered-empty ("No runs match these filters." plus Clear), error
   with Retry, and a partial failure that keeps the rest of the page working.
8. **Evidence is one click from everything.** A claim leads to its source URL and snippet, an AEO cell to the actual
   answers, a rule to the rejection that proposed it, and a publication to its PR or delivery.
9. **The flow carries you through.** After a decision, focus moves to the next undecided item. "3 of 5 decided" is
   always visible, and coming back restores your place in the queue.
10. **Motion is restrained and documented.** At most 200ms, ease-out, transform and opacity only, and only after an
    action the user started. Nothing animates on keyboard-repeat actions, and reduced motion is honored.

## What to avoid

- **Score soup.** Unlabeled 0–1 floats, signal bars and a "score" ahead of the content. This is the current inbox's
  main flaw.
- **A dashboard on top of a work queue.** KPI cards above the inbox push the work below the fold.
- **The wrong confirm weight.** Modals on reversible actions, or the opposite: a one-click external publish with no
  consequence summary.
- **Disabled buttons with no reason.** Keep the control live and explain what's missing (Primer, Vercel).
- **Toasts as the only record.** A publish result, rollback or error must persist on the object it changed.
- **Color as decoration.** Rainbow charts, a heat gradient for a 4-step value, red/green diff colors that collide with
  verdict colors, or the brand orange used for status.
- **Generic or misleading empty states.** "No data", or a create-first CTA when filters are hiding items (Stripe).
- **Blank pages on partial failure, and health that lives only on the ops page.** Silent failure is the category's
  worst sin, so surface it where the user is working.
- **Vague verbs.** "Continue", "Submit", "OK". Name the act and the count: "Approve 3 eligible edits".
- **Spinner flash and layout shift.** Indicators that show for under 300ms, or skeletons in the wrong shape.
- **AI theatre.** Sparkle icons, chat wrappers around a review task, or a confidence score without its evidence.
- **Configuration sprawl.** Peec offers 15 prompt columns. Ship a short default with an opinionated sort, and put the
  rest behind column settings.
- **Templated editorial chrome.** Cream canvas, serif everything, all-caps eyebrows, hairlines everywhere, identical
  shadowed cards.
- **Desktop layouts squeezed onto a phone.** Side-by-side panes, sideways-scrolling nav, targets under 44px, inputs
  under 16px. On a phone, use list-then-detail push navigation with a sticky action bar.
