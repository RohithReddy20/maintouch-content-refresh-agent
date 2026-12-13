/**
 * Silent-failure health monitor (product spec §2.2): one report per workspace that surfaces, prominently and with
 * stable alert ids, the failures a weekly agent otherwise hides — a missing / revoked GSC token, a GSC sync that
 * stopped, fixture data standing in for live data, a stale crawl, failed (scheduled) refresh runs, dead-lettered
 * jobs — plus the two site-level content findings a per-page refresh must not try to fix (offer-copy
 * contradictions, cannibalization clusters).
 *
 * Read-only and passive by default: it reads persisted state (token-refresh and sync failures are recorded in
 * workspaces.gsc_last_error by the GSC connector). `probeToken: true` additionally exercises the token refresh in
 * live mode so a revoked grant is detected before the next scheduled sync.
 */
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { pages, refreshRuns, workspaces } from "../db/schema.js";
import { getValidAccessToken, isAuthLastError, parseGscLastError, type GscOAuthOptions } from "../gsc/oauth.js";
import { GSC_MODE_LABELS, gscStatus, type GscStatus } from "../gsc/status.js";
import {
  findCannibalizationClusters,
  findOfferCopyContradictions,
  SUPERSEDED_RUN_ERROR,
  type CannibalizationCluster,
  type OfferCopyFinding,
} from "./site-findings.js";

export type HealthAlertKind =
  | "gsc_token_missing"
  | "gsc_token_expired"
  | "gsc_sync_stale"
  | "gsc_fixture_mode"
  | "crawl_stale"
  | "runs_failed"
  | "jobs_dead_lettered"
  | "offer_copy_contradiction"
  | "cannibalization_cluster";

export type HealthSeverity = "critical" | "warning" | "info";

export interface HealthAlert {
  /** Stable across checks while the condition persists (UI dedupe / acknowledgement key). */
  id: string;
  kind: HealthAlertKind;
  severity: HealthSeverity;
  title: string;
  detail: string;
  evidence: Record<string, unknown>;
  recommendation: string;
  detectedAt: string;
}

export interface DeadLetterSummary {
  queue: string;
  count: number;
  lastError?: string;
}

export interface HealthReport {
  workspaceId: string;
  status: "ok" | "degraded" | "critical";
  checkedAt: string;
  gsc: GscStatus;
  crawl: { lastCrawlAt: string | null; ageDays: number | null; stale: boolean };
  runs: { failedLast7d: number; byState: Record<string, number> };
  alerts: HealthAlert[];
  siteFindings: { offerCopy: OfferCopyFinding | null; cannibalizationClusters: CannibalizationCluster[] };
  /** Checks that could not run (they never fail the whole report). */
  errors: string[];
}

export interface ComputeHealthOptions {
  now?: Date;
  deadLetters?: () => Promise<DeadLetterSummary[]>;
  /** Live mode only: exercise the token refresh so a revoked grant shows up now, not at the next sync. */
  probeToken?: boolean;
  oauth?: GscOAuthOptions;
}

export const HEALTH_THRESHOLDS = {
  crawlStaleDays: 7,
  gscSyncStaleDays: 7,
  failedRunWindowDays: 7,
} as const;

export class WorkspaceNotFoundError extends Error {
  readonly status = 404;
  constructor(workspaceId: string) {
    super(`workspace ${workspaceId} not found`);
    this.name = "WorkspaceNotFoundError";
  }
}

const DAY_MS = 86_400_000;
const SEVERITY_RANK: Record<HealthSeverity, number> = { critical: 0, warning: 1, info: 2 };
/** Within a severity: system failures first, then data freshness, then site-level content findings. */
const KIND_ORDER: HealthAlertKind[] = [
  "gsc_token_missing",
  "gsc_token_expired",
  "runs_failed",
  "jobs_dead_lettered",
  "gsc_sync_stale",
  "crawl_stale",
  "offer_copy_contradiction",
  "cannibalization_cluster",
  "gsc_fixture_mode",
];
const ageDays = (from: Date, now: Date) => Math.round(((now.getTime() - from.getTime()) / DAY_MS) * 10) / 10;
const pathOf = (url: string) => {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
};

function gscAlerts(ws: { id: string }, gsc: GscStatus, now: Date): HealthAlert[] {
  const at = now.toISOString();
  const out: HealthAlert[] = [];
  const live = gsc.mode === "live_oauth";
  const connectHint = gsc.oauthConfigured
    ? "Connect Google Search Console (Settings → GSC → Connect)."
    : "Set GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET on the API server, then connect Google Search Console.";

  if (!live) {
    const fixtureRows = gsc.rowsBySource.fixture_replay;
    out.push({
      id: `gsc_fixture_mode:${ws.id}`,
      kind: "gsc_fixture_mode",
      severity: "info",
      title: fixtureRows ? `${GSC_MODE_LABELS.fixture_replay} uses synthetic search data` : "No search traffic data in use",
      detail: fixtureRows
        ? `Priorities use ${fixtureRows} recorded fixture rows through ${gsc.latestWeekBySource.fixture_replay}. Search traffic, click-through rates, and positions for this source are synthetic.`
        : "The selected search data source has no metrics for this website. Traffic decay, click-through rate, and ranking position contribute zero to its page priorities.",
      evidence: { mode: gsc.mode, label: gsc.label, rowsBySource: gsc.rowsBySource, connected: gsc.connected },
      recommendation: gsc.connected
        ? `Search Console is connected: switch the data source to ${GSC_MODE_LABELS.live_oauth} and run a sync.`
        : `${connectHint} Then switch to ${GSC_MODE_LABELS.live_oauth}.`,
      detectedAt: at,
    });
  }
  if (live && !gsc.connected && !gsc.connectionVersion) {
    out.push({
      id: `gsc_token_missing:${ws.id}`,
      kind: "gsc_token_missing",
      severity: "critical",
      title: `${GSC_MODE_LABELS.live_oauth} is selected but no Google token is stored`,
      detail:
        `The workspace reads live_oauth GSC rows (${gsc.rowsBySource.live_oauth} stored) but has no refresh token, so ` +
        `no sync can run and priorities silently go stale.`,
      evidence: { mode: gsc.mode, oauthConfigured: gsc.oauthConfigured, liveRows: gsc.rowsBySource.live_oauth },
      recommendation: `${connectHint} Or switch back to ${GSC_MODE_LABELS.fixture_replay}.`,
      detectedAt: at,
    });
  }
  if (gsc.connected && isAuthLastError(gsc.lastError)) {
    const parsed = parseGscLastError(gsc.lastError);
    out.push({
      id: `gsc_token_expired:${ws.id}`,
      kind: "gsc_token_expired",
      severity: live ? "critical" : "warning",
      title: parsed?.code === "invalid_grant" ? "Google Search Console token expired or revoked" : "Google Search Console token refresh is failing",
      detail:
        `${gsc.lastError}. ` +
        (live ? "Live GSC sync cannot run until the connection is restored." : "Not used right now (fixture mode), but live sync will fail."),
      evidence: { code: parsed?.code ?? null, lastError: gsc.lastError, tokenExpiresAt: gsc.tokenExpiresAt, lastSyncAt: gsc.lastSyncAt, propertyUrl: gsc.propertyUrl },
      recommendation:
        parsed?.code === "not_configured" || parsed?.code === "invalid_client"
          ? "Fix GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET on the API server, then reconnect Google Search Console."
          : "Reconnect Google Search Console (the refresh token was revoked, expired or lost its Search Console scope).",
      detectedAt: at,
    });
  } else if (live && gsc.connected) {
    const lastSync = gsc.lastSyncAt ? new Date(gsc.lastSyncAt) : null;
    const age = lastSync ? ageDays(lastSync, now) : null;
    const stale = age === null || age > HEALTH_THRESHOLDS.gscSyncStaleDays;
    if (stale || gsc.lastError) {
      out.push({
        id: `gsc_sync_stale:${ws.id}`,
        kind: "gsc_sync_stale",
        severity: "warning",
        title: gsc.lastError
          ? "GSC sync is failing"
          : age === null
            ? "GSC has never been synced"
            : `GSC data is ${Math.floor(age)} days old`,
        detail:
          (age === null ? "No live sync has completed yet." : `Last successful sync ${age} days ago (threshold ${HEALTH_THRESHOLDS.gscSyncStaleDays}).`) +
          (gsc.lastError ? ` Last error: ${gsc.lastError}.` : "") +
          (gsc.propertyUrl ? "" : " No Search Console property is selected."),
        evidence: { lastSyncAt: gsc.lastSyncAt, ageDays: age, lastError: gsc.lastError, propertyUrl: gsc.propertyUrl, liveRows: gsc.rowsBySource.live_oauth },
        recommendation: gsc.propertyUrl
          ? "Run a GSC sync (POST /api/workspaces/:ws/gsc/sync) and check the worker's gsc-sync queue."
          : "Reconnect with a Google account that has access to this site's Search Console property.",
        detectedAt: lastSync?.toISOString() ?? at,
      });
    }
  }
  return out;
}

export async function computeHealth(db: Db, workspaceId: string, opts: ComputeHealthOptions = {}): Promise<HealthReport> {
  const now = opts.now ?? new Date();
  const checkedAt = now.toISOString();
  const errors: string[] = [];
  const [ws] = await db
    .select({ id: workspaces.id, lastCrawlAt: workspaces.lastCrawlAt, coverage: workspaces.crawlCoverage, gscMode: workspaces.gscMode, refresh: workspaces.gscRefreshTokenEnc })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  if (!ws) throw new WorkspaceNotFoundError(workspaceId);

  if (opts.probeToken && ws.gscMode === "live_oauth" && ws.refresh) {
    // Failures are persisted to gsc_last_error by getValidAccessToken and picked up by gscStatus below.
    await getValidAccessToken(db, workspaceId, { ...opts.oauth, now }).catch(() => undefined);
  }

  const cutoff = new Date(now.getTime() - HEALTH_THRESHOLDS.failedRunWindowDays * DAY_MS);
  const failedAt = sql`coalesce(${refreshRuns.completedAt}, ${refreshRuns.updatedAt})`;
  const [gsc, [crawlRow], stateRows, failedRows, deadLetters, findings] = await Promise.all([
    gscStatus(db, workspaceId),
    db
      .select({ lastMs: sql<number | null>`(extract(epoch from max(${pages.lastCrawledAt})) * 1000)::float8`, pages: sql<number>`count(*)::int` })
      .from(pages)
      .where(eq(pages.workspaceId, workspaceId)),
    db
      .select({ state: refreshRuns.state, n: sql<number>`count(*)::int` })
      .from(refreshRuns)
      .where(eq(refreshRuns.workspaceId, workspaceId))
      .groupBy(refreshRuns.state),
    db
      .select({
        id: refreshRuns.id,
        trigger: refreshRuns.trigger,
        error: refreshRuns.error,
        atMs: sql<number>`(extract(epoch from ${failedAt}) * 1000)::float8`,
        url: pages.url,
      })
      .from(refreshRuns)
      .innerJoin(pages, eq(pages.id, refreshRuns.pageId))
      .where(
        and(
          eq(refreshRuns.workspaceId, workspaceId),
          eq(refreshRuns.state, "failed"),
          sql`${failedAt} >= ${cutoff.toISOString()}::timestamptz`,
          sql`${refreshRuns.error} is distinct from ${SUPERSEDED_RUN_ERROR}`,
        ),
      )
      .orderBy(sql`${failedAt} desc`),
    opts.deadLetters
      ? opts.deadLetters().catch((err: unknown) => {
          errors.push(`dead-letter check failed: ${err instanceof Error ? err.message : String(err)}`);
          return null;
        })
      : Promise.resolve([] as DeadLetterSummary[]),
    Promise.all([findOfferCopyContradictions(db, workspaceId), findCannibalizationClusters(db, workspaceId)]).catch((err: unknown) => {
      errors.push(`site findings failed: ${err instanceof Error ? err.message : String(err)}`);
      return [null, [] as CannibalizationCluster[]] as const;
    }),
  ]);
  const [offerCopy, clusters] = findings;

  const alerts: HealthAlert[] = gscAlerts(ws, gsc, now);

  // Crawl staleness: last full crawl, else the newest page crawl.
  const lastCrawl = ws.lastCrawlAt ?? (crawlRow?.lastMs != null ? new Date(Number(crawlRow.lastMs)) : null);
  const crawlAge = lastCrawl ? ageDays(lastCrawl, now) : null;
  const coverage = ws.coverage;
  const older = coverage ? Math.max(0, Number(crawlRow?.pages ?? 0) - coverage.stored) : 0;
  const partial = coverage && (coverage.failed || coverage.blocked || coverage.omitted || older);
  const crawlStale = crawlAge === null || crawlAge > HEALTH_THRESHOLDS.crawlStaleDays;
  if (partial || crawlStale) {
    alerts.push({
      id: `crawl_stale:${workspaceId}`,
      kind: "crawl_stale",
      severity: "warning",
      title: partial ? "Latest crawl has gaps" : crawlAge === null ? "Site has never been crawled" : `Last crawl was ${Math.floor(crawlAge)} days ago`,
      detail: partial ?
        `${coverage.stored} of ${coverage.discovered} discovered pages imported. ${coverage.failed} failed, ${coverage.blocked} blocked, ${coverage.omitted} over limit. ${older} additional pages in the library. Check missing pages before drafting.` :
        `Refreshes are drafted against the stored page snapshot; a crawl older than ${HEALTH_THRESHOLDS.crawlStaleDays} days ` +
        `means drafts may target text that has changed on the live site (stale-snapshot guard will then fail runs).`,
      evidence: { coverage, older, lastCrawlAt: lastCrawl?.toISOString() ?? null, ageDays: crawlAge, pages: Number(crawlRow?.pages ?? 0), thresholdDays: HEALTH_THRESHOLDS.crawlStaleDays },
      recommendation: "Re-crawl the site (POST /api/workspaces/:ws/crawl) and check the workspace-crawl queue for failures.",
      detectedAt: checkedAt,
    });
  }

  // Failed runs in the window (superseded M1 eval runs are bookkeeping, not failures).
  const byState: Record<string, number> = {};
  for (const r of stateRows) byState[r.state] = Number(r.n);
  const failures = failedRows.map((r) => ({ runId: r.id, trigger: r.trigger, url: r.url, error: r.error, at: new Date(Number(r.atMs)).toISOString() }));
  for (const [scheduled, list] of [
    [true, failures.filter((f) => f.trigger === "schedule")],
    [false, failures.filter((f) => f.trigger !== "schedule")],
  ] as const) {
    if (list.length === 0) continue;
    alerts.push({
      id: scheduled ? `runs_failed:schedule:${workspaceId}` : `runs_failed:${workspaceId}`,
      kind: "runs_failed",
      severity: scheduled ? "critical" : "warning",
      title: `${list.length} ${scheduled ? "scheduled " : ""}refresh run${list.length === 1 ? "" : "s"} failed in the last ${HEALTH_THRESHOLDS.failedRunWindowDays} days`,
      detail: list
        .slice(0, 3)
        .map((f) => `${pathOf(f.url)}: ${(f.error ?? "no error recorded").slice(0, 200)}`)
        .join("; "),
      evidence: { failures: list.slice(0, 10), total: list.length },
      recommendation: scheduled
        ? "The weekly schedule is not producing drafts: open the failed runs' step timelines, fix the cause, then re-run them manually."
        : "Open the failed runs' step timelines (GET /api/runs/:runId/steps) and re-run after fixing the cause.",
      detectedAt: list[0]!.at,
    });
  }

  // Dead-lettered jobs (pg-boss dead-letter queue, injected by the engine).
  if (deadLetters === null) {
    alerts.push({
      id: `jobs_dead_lettered:${workspaceId}:check`,
      kind: "jobs_dead_lettered",
      severity: "warning",
      title: "Dead-letter queue could not be read",
      detail: errors.find((e) => e.startsWith("dead-letter")) ?? "unknown error",
      evidence: {},
      recommendation: "Check the worker / pg-boss connection; dead-lettered jobs cannot be ruled out.",
      detectedAt: checkedAt,
    });
  } else {
    for (const d of deadLetters.filter((x) => x.count > 0)) {
      alerts.push({
        id: `jobs_dead_lettered:${workspaceId}:${d.queue}`,
        kind: "jobs_dead_lettered",
        severity: "warning",
        title: `${d.count} job${d.count === 1 ? "" : "s"} dead-lettered from ${d.queue}`,
        detail: `Jobs exhausted their retries and were moved to the dead-letter queue.${d.lastError ? ` Last error: ${d.lastError.slice(0, 300)}` : ""}`,
        evidence: { queue: d.queue, count: d.count, lastError: d.lastError ?? null },
        recommendation: "Inspect the dead-lettered jobs (Reliability console), fix the cause and re-enqueue them.",
        detectedAt: checkedAt,
      });
    }
  }

  // Site-level content findings (Observer decisions: route to owners, never fix hunk by hunk).
  if (offerCopy) {
    alerts.push({
      id: offerCopy.id,
      kind: "offer_copy_contradiction",
      severity: "warning",
      title: `Offer copy on ${offerCopy.affectedPages} of ${offerCopy.scannedPages} ${offerCopy.pageType} posts needs checking against ${offerCopy.pricing.urls.map(pathOf).join(", ") || "the pricing facts"}`,
      detail: offerCopy.summary,
      evidence: {
        affectedPages: offerCopy.affectedPages,
        scannedPages: offerCopy.scannedPages,
        pagesWithOfferLanguage: offerCopy.pagesWithOfferLanguage,
        classes: offerCopy.classes
          .filter((c) => c.status === "contradicted")
          .map((c) => ({ class: c.class, contradictingPages: c.contradictingPages, claimedValues: c.claimedValues, referenceValues: c.referenceValues, example: c.examples[0] ?? null })),
        affectedUrls: offerCopy.affectedUrls,
        pricingEvidence: offerCopy.pricing.evidence,
        routeTo: offerCopy.routeTo,
      },
      recommendation: offerCopy.recommendation,
      detectedAt: checkedAt,
    });
  }
  for (const c of clusters) {
    alerts.push({
      id: c.id,
      kind: "cannibalization_cluster",
      severity: "warning",
      title: `${c.urls.length} pages have overlapping wording for "${c.topic}"`,
      detail: `${c.urls.map(pathOf).join(", ")} — ${c.links.length} block-level overlap(s) (${c.sources.join(", ")}).`,
      evidence: {
        urls: c.urls,
        topic: c.topic,
        sharedQueries: c.sharedQueries,
        sharedHeadings: c.sharedHeadings,
        sources: c.sources,
        runIds: c.runIds,
        primaryUrl: c.primaryUrl,
        primaryBasis: c.primaryBasis,
        observedQueries: c.observedQueries,
        links: c.links.map((l) => ({ from: l.fromUrl, to: l.toUrl, source: l.source, candidate: l.candidate, matched: `${l.matchedField}: ${l.matchedText}`, similarity: l.similarity, tokenOverlap: l.tokenOverlap })),
      },
      recommendation: c.recommendation,
      detectedAt: checkedAt,
    });
  }

  alerts.sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
      Number(b.evidence.urls instanceof Array ? b.evidence.urls.length : 0) - Number(a.evidence.urls instanceof Array ? a.evidence.urls.length : 0) ||
      a.id.localeCompare(b.id),
  );
  const status = alerts.some((a) => a.severity === "critical") ? "critical" : alerts.some((a) => a.severity === "warning") ? "degraded" : "ok";

  return {
    workspaceId,
    status,
    checkedAt,
    gsc,
    crawl: { lastCrawlAt: lastCrawl?.toISOString() ?? null, ageDays: crawlAge, stale: crawlStale },
    runs: { failedLast7d: failures.length, byState },
    alerts,
    siteFindings: { offerCopy, cannibalizationClusters: clusters },
    errors,
  };
}
