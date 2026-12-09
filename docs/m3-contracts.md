# M3 contracts: Approval Inbox UI (`apps/web`)

These are locked before parallel work starts. Change one only through the lead.

## Ownership (disjoint)

| Owner | Files |
|---|---|
| Lead | `apps/web/{index.html,vite.config.ts,tsconfig.json,package.json}`, `src/main.ts`, `src/App.svelte`, `src/styles/*`, `src/lib/api/{http,events,workspaces}.ts`, `src/lib/api.ts`, `src/lib/{router,workspace,sse,resource,toast}.svelte.ts`, `src/lib/format.ts`, `src/lib/ui/*`, `src/lib/shell/*`, root `package.json`, `docs/*` |
| A: API client | `src/lib/api/{runs,brand,signals,ops,gsc,evals,webhook}.ts`, `apps/api/src/api/web-contract.typetest.ts` |
| V1: Inbox | `src/views/inbox/**`, `src/lib/diff.ts` (+ `diff.test.ts`) |
| V2: Brand & Rules | `src/views/brand/**` |
| V3: Runs & Reliability | `src/views/runs/**` |
| V4: AEO & Prioritization | `src/views/aeo/**` |
| V5: Evals | `src/views/evals/**` |
| X: E2E harness | `apps/web/e2e/**`, `apps/web/playwright.config.ts`, `apps/api/src/scripts/e2e-workspace.ts` |
| R: README | root `README.md` |

A view agent may add `*.test.ts` files and helper `.ts`/`.svelte.ts` modules inside its own folder only. Something
a view needs from a lead-owned file goes to the lead. Do not edit it.

## Stack rules

- Svelte 5 runes only: `$state`, `$derived`, `$effect`, `$props`, `$bindable`, snippets (`{#snippet}` / `{@render}`).
  Shared state lives in classes inside `*.svelte.ts` modules.
- Not allowed: `export let`, `svelte/store`, `$:`, `on:click` (use `onclick`), `<slot>`, `createEventDispatcher`.
- Import aliases: `$lib/...` → `apps/web/src/lib/...`. Shared enums and types come from `@maintouch/shared`:
  `RUN_STATES`, `REJECTION_REASONS`, `INVARIANT_IDS`, `CHANGE_TYPES`, `RunState`, `ClaimStatus`, …
- No UI fixtures and no hardcoded data. Every number on screen comes from the API. If data is missing, show a real
  empty state that says what to do.
- No `alert()`, `confirm()` or `prompt()`. Use `Modal` or an inline confirm, so headless E2E never blocks.
- `pnpm --filter @maintouch/web typecheck` (svelte-check `--fail-on-warnings`) must stay at 0 errors and 0 warnings.
  That includes a11y warnings: label every input, give clickable non-buttons a role and keyboard handling, and
  prefer real `<button>`s.

## Design tokens (`src/styles/tokens.css`)

The redesign ("Action Hub", `DESIGN_PLAN.md`) replaced the M3 "Editorial Ops Desk" palette. Use only these variables, and
never write a hex value in a component.

- **Paper:**
  - surfaces `--canvas` (#F6F6F6) and `--surface` (#FFFFFF);
  - fills `--wash` and `--wash-strong`;
  - rules `--line` and `--line-strong`;
  - form-field borders `--line-input` (3.2:1).
- **Ink:** `--ink` (#0A0A0A), `--text-2` (#666, 5.3:1 on the canvas), and `--text-3` (non-essential text only).
- **One meaning per colour:**
  - `--signal` (#FF6600) means **your move**: the primary action, anything awaiting a decision, and the agent's
    proposed words. Text on it is ink.
  - `--ok` / `--ok-fill` means verified, passed or approved.
  - `--review` / `--review-ring` means needs a look, and is always drawn hollow.
  - `--bad` / `--bad-fill` means ungrounded, blocked or failed.
  - Each colour also has `-tint` and `-line` variants.
- **Type:**
  - Switzer (`--font-ui`) for everything, with tabular figures (`.num`).
  - Gambarino (`--font-display`, `.display` or `.title`) only for page titles, the page under review, hero numbers and
    modal or empty-state titles.
  - `ui-monospace` (`--font-mono`, `.mono`) for hashes and ids only.
  - Sizes: `--t-meta` 12, `--t-ui` 14, `--t-read` 16, `--t-title` 22, `--t-display` 34.
- **Shape:**
  - Radii `--r-1` (2px) for controls and `--r-2` (4px) for panels.
  - Depth `--z-1` and `--z-2`, plus `--keycap`.
  - Focus is a 2px ink outline.
- **Motion:**
  - Easing `--ease-out`, `--ease-in-out`, `--ease-drawer` and `--ease-success`.
  - Durations `--d-hover` 120, `--d-press` 150, `--d-exit` 160, `--d-enter` 200, `--d-toast` and `--d-modal` 240,
    `--d-sheet` 300.
  - Only `transform` and `opacity` animate. The JS helpers live in `$lib/motion` (`rise`, `sink`, `reveal`, `pop`).
- **Legacy names** (`--act`, `--hair`, `--graphite`, `--warn`, `--card`, `--t-sm`, …) were removed in the redesign.
  Use the tokens above.

## Lead-provided modules (import, don't re-implement)

- **`$lib/api`:** typed client (barrel), with `ApiError` (`status`, `code`, `message`, `details`, `isNetwork`) and `errorMessage(err)`.
- **`$lib/resource.svelte`:** `resource(fetcher)` returns a `Resource<T>` with `data`, `error`, `loading`, `loadedAt` and
  `load()`. `load()` aborts the previous call and keeps stale data while reloading. Typical use:
  `const r = resource((signal) => listRuns(ws, {...}, signal)); $effect(() => { r.load(); });`
  The effect tracks reactive reads made synchronously inside the fetcher.
- **`$lib/workspace.svelte`:** `workspace.id` (string | null), `workspace.current` (`WorkspaceDetail`), `workspace.list`,
  `workspace.reload()`. The workspace comes from the `?ws=` hash parameter, else the first workspace (maintouch.com).
- **`$lib/router.svelte`:**
  - Hash routes `#/<view>[/<id>][?ws=<uuid>&k=v]`, where view is `inbox | brand | runs | aeo | evals`.
  - `router.view`, `router.id`, `router.query`.
  - `router.go(view, id?, query?)` keeps `ws`. `router.href(view, id?, query?)` builds the string for `<a href>`.
  - `router.setQuery(patch)` updates the query (`null` removes a key).
- **`$lib/sse.svelte`:**
  - `live.state` is `connecting | live | reconnecting | offline`.
  - `live.subscribe(types | "*", fn)` returns an unsubscribe function. `fn` runs for each matching event, and with
    `undefined` after a reconnect, so a REST refetch catches up.
  - Use it inside `$effect(() => live.subscribe(["run.state"], () => r.load()))`.
- **`$lib/toast.svelte`:** `toast.push({ tone: "ok"|"warn"|"bad"|"info", title, body?, link?: { href, label } })`.
- **`$lib/format`:** `usd(n)`, `int(n)`, `pct(n, digits?)`, `signedPct`, `relTime(iso)`, `dateTime(iso)`,
  `shortSha(s)`, `pathOf(url)`, `duration(ms)`, `truncate(s, n)`.
- **Redesign additions:**
  - `$lib/ui/PixelStrip` is the claim-pixel signature: `cells | counts`, `label`, `size`, `columns`, `interactive`,
    `stagger`.
  - `$lib/ui/PageHeader` takes `title`, `lede`, `actions` and `meta`.
  - `$lib/ui/Disclosure` takes `title`, `summary` and a bindable `open`.
  - The `.marked` class adds corner registration marks; `.table-scroll` scrolls a wide table inside its own box.
- **`$lib/ui/*`:**
  - `Badge {tone, children}`, `Button {variant: primary|secondary|ghost|danger, size?: sm|md, ...button attrs}`;
  - `Panel {title?, actions?, children}`, `Modal {open (bindable), title, children, footer?}`;
  - `Loading {label?}`, `ErrorNotice {error, retry?}`, `EmptyState {title, children?}`;
  - `ExternalLink {href, children?}`, `Segmented {options: {value,label,count?}[], value (bindable), label}`.

## API client (A)

All functions take an optional final `signal?: AbortSignal` (reads) and return the exact JSON the API sends. Types are
hand-written in each module and proven against the API's real return types by `apps/api/src/api/web-contract.typetest.ts`
(type-only, runs in `pnpm typecheck`). Function names:

- **runs.ts:**
  - Reads: `listRuns(ws, {state?, trigger?, limit?, offset?})`, `getRun(runId)`, `getRunSteps(runId)`,
    `getRunPublications(runId)`, `previewRun(runId, adapter?)`.
  - Review: `reviewHunk(runId, hunkId, {action, editedText?, reason?, note?})`, `bulkApprove(runId, {hunkIds?, override?})`,
    `rejectRun(runId, {reason, note?})`.
  - Publishing: `publishRun(runId, {adapterType?})`, `rollbackRun(runId, {publicationId?})`.
- **brand.ts:** `getBrand(ws)`, `listBrandVersions(ws)`, `searchFacts(ws, {q?, category?, limit?, offset?})`, `getLocked(ws)`,
  `getBannedClaims(ws)`, `listRules(ws, {status?})`, `acceptRule(ruleId)`, `dismissRule(ruleId)`.
- **signals.ts:** `getAeo(ws, {batchId?})`, `getPriorities(ws, {limit?})`, `getCooldowns(ws)`, `getCosts(ws, {groupBy})`,
  `listPages(ws, {...})`, `getPage(ws, pageId)`.
- **ops.ts:**
  - Health: `getHealth(ws)`, `getAlerts(ws)`, `getReliability(ws)`, `getSchedule(ws)`, `getCmsHealth(ws)`, `getApiHealth()`.
  - Actions: `updateSettings(ws, patch)`, `startCrawl(ws, {urls?})`, `startRefresh(ws, {pageId?, overrideCooldown?, limit?})`.
- **gsc.ts:** `getGscStatus(ws)`, `setGscMode(ws, mode)`, `gscAuthorizeUrl(ws)` (calls `GET …/gsc/oauth/authorize` and
  returns `{url}`), `syncGsc(ws)`.
- **evals.ts:** `getGolden(ws)`, `getNegativeControls(ws)`, `listEvalCases(ws, {kind?})`, `listEvalRuns(ws, {includeResults?})`,
  `getEvalRun(ws, id)`, `runEvals(ws, {suites?, runIds?, judge?})`, `getRounds()`.
- **webhook.ts:** `listWebhookDeliveries({workspaceId, direction?, limit?})`, `listReceiverDocuments({workspaceId, path?})`.

## Stable test ids (`data-testid`) for the E2E harness

- **Shell:**
  - `nav-<view>` (the desktop sidebar) and `tab-<view>` (the mobile tab bar);
  - `sse-status`, with `data-state` set to the live state;
  - `workspace-name`;
  - `toast`, with any link inside it as `toast-link`.
- **View roots:** `view-inbox`, `view-brand`, `view-runs`, `view-aeo` and `view-evals`, each rendered once its first data has loaded.
- **Inbox (V1):**
  - Queue:
    - `run-filter-awaiting_approval|published|rejected|all`;
    - `run-item` (`data-run-id`, `data-state`);
    - `review-workspace` (`data-run-id`).
  - Hunk cards:
    - `hunk-card` (`data-hunk-id`, `data-status` = pending|approved|rejected|edited, `data-eligible` = true|false);
    - inside a card: `hunk-approve`, `hunk-edit`, `hunk-edit-text`, `hunk-edit-save`, `hunk-reject`, `reject-reason`
      (a `<select>`), `reject-note` and `reject-submit`.
  - Bulk approve: `bulk-approve`, `bulk-override`, `bulk-result`.
  - Publish: `publish-open`, `publish-modal`, `publish-adapter-github_pr`, `publish-adapter-webhook`, `publish-preview`,
    `publish-confirm` and `publish-result` (contains the commit SHA or delivery id).
  - Rollback: `rollback`, `rollback-confirm`, `rollback-result`.
  - Reject run: `reject-run-open`, `reject-run-reason`, `reject-run-submit`.
- **Brand (V2):** `finding-offer`, `finding-cluster`, `rule-item` (`data-rule-id`, `data-status`), `rule-accept`,
  `rule-dismiss`, `brand-version`, `fact-search`, `fact-item`, `settings-save`.
- **Runs (V3):** `health-alert`, `worker-status`, `step-timeline`, `cost-ledger`, `crawl-start`, `refresh-start`,
  `publication-item`, `delivery-item`.
- **AEO (V4):** `aeo-matrix`, `aeo-cell`, `competitor-item`, `excluded-drawer`, `priority-row`, `gsc-mode-toggle`,
  `gsc-connect`, `gsc-sync`.
- **Evals (V5):** `rounds-table`, `negative-controls`, `eval-case`, `eval-run-start`, `judge-toggle`, `eval-suite-result`.

## Shared dev resources

- The lead keeps one API running at `http://localhost:3001`, with the engine and workers on, against the real DB.
  Don't start, stop or restart it. To run your own UI, use `pnpm --filter @maintouch/web exec vite --port <unique port> --bypass-lock` (Vite 8 locks the project per dev server);
  the proxy targets :3001.
- **The seeded maintouch.com workspace is read-only for everyone.** Never call a mutating endpoint against it, and
  never refresh, publish, review, accept or settings-PATCH it. Exercise mutations only on a disposable clone from
  `pnpm --filter @maintouch/api run e2e:workspace -- create` (X provides it) or in unit tests. Delete the clone
  afterwards.
