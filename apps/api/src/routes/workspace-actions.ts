/**
 * Workspace mutations: settings PATCH (+ pg-boss schedule reconciliation), crawl and refresh triggers.
 * Crawl / refresh need the workflow engine (503 `worker_unavailable` without one); settings never do.
 */
import { requireCallCapacity } from "../llm/call-limit.js";
import { and, eq, getTableColumns } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { GscSourceSchema } from "@maintouch/shared";
import { requireEngine, runningEngine, type AppDeps } from "../api/deps.js";
import { ApiError, notFound } from "../api/errors.js";
import { getPriorities } from "../api/queries/signals.js";
import { getWorkspaceDetail, requireWorkspace } from "../api/queries/workspaces.js";
import { cooldownStatus } from "../api/serialize.js";
import { parseJson, parseParams, uuid, WsParams } from "../api/validate.js";
import { CMS_ADAPTER_TYPES, pages, refreshRuns, workspaces } from "../db/schema.js";
import { lockForPath } from "../crawler/classify.js";
import { GitHubTargetSchema } from "../cms/github-target.js";
import { onboardingStatus } from "../onboarding/service.js";
import { sitemapFor } from "../onboarding/urls.js";
import { setGscMode } from "../gsc/status.js";
import { lastNoChangeAt } from "../refresh/cooldown.js";
import { hasEditableContent, lockedPathsFor, loadActiveProfile } from "../refresh/context.js";
import { RunLockError } from "../refresh/state-machine.js";
import { validateCrawlUrls } from "../worker/crawl.js";
import type { ScheduleSyncResult } from "../worker/engine.js";

/* ------------------------------------------------------------------ */
/* Cron validation (pg-boss only reports a bad cron when scheduling)   */
/* ------------------------------------------------------------------ */

const CRON_FIELDS: readonly { name: string; min: number; max: number }[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 },
];

/** Problem with a 5-field numeric cron expression (`*`, `n`, `a-b`, `x/step`, lists), or null when valid. */
export function cronProblem(expr: string): string | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return `expected 5 cron fields (minute hour day-of-month month day-of-week), got ${parts.length}`;
  for (const [i, part] of parts.entries()) {
    const f = CRON_FIELDS[i]!;
    for (const item of part.split(",")) {
      const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
      if (!m) return `invalid ${f.name} field "${part}"`;
      const nums = [m[2], m[3]].filter((x): x is string => x !== undefined).map(Number);
      if (nums.some((n) => n < f.min || n > f.max)) return `${f.name} out of range ${f.min}-${f.max} in "${part}"`;
      if (nums.length === 2 && nums[0]! > nums[1]!) return `descending range in ${f.name} field "${part}"`;
      if (m[4] !== undefined && Number(m[4]) < 1) return `step must be ≥ 1 in ${f.name} field "${part}"`;
    }
  }
  return null;
}

const CronSchema = z
  .string()
  .trim()
  .max(100)
  .superRefine((v, ctx) => {
    const problem = cronProblem(v);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  })
  .transform((v) => v.split(/\s+/).join(" "));

const SettingsBody = z
  .strictObject({
    name: z.string().trim().min(1).max(120).optional(),
    sitemapUrl: z.string().trim().min(1).max(2000).nullish(),
    github: GitHubTargetSchema.optional(),
    cooldownDays: z.number().int().min(0).max(365).optional(),
    /** Max fraction of the page a refresh may change (diff_budget invariant). */
    diffBudget: z.number().gt(0).max(1).optional(),
    cmsAdapter: z.enum(CMS_ADAPTER_TYPES).optional(),
    /** null = the built-in loopback receiver (/api/webhook-receiver). */
    webhookUrl: z.url({ protocol: /^https?$/ }).max(2000).nullable().optional(),
    scheduleEnabled: z.boolean().optional(),
    gscAutoSync: z.boolean().optional(),
    scheduleCron: CronSchema.optional(),
    scheduleMaxRuns: z.number().int().min(0).max(20).optional(),
    gscMode: GscSourceSchema.optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), { message: "no settings to change" });

const CrawlBody = z.strictObject({
  /** Specific on-site URLs (absolute or site-relative). Omit for a full polite sitemap crawl. */
  urls: z.array(z.string().trim().min(1).max(2000)).min(1).max(50).optional(),
});

const RefreshBody = z
  .strictObject({
    pageId: uuid.optional(),
    /** Manual runs of a specific page only: bypass the publish cooldown (persisted on the run, shown in the UI). */
    overrideCooldown: z.boolean().optional(),
    /** Without pageId: start runs for the prioritizer's top `limit` candidates (default 1). */
    limit: z.number().int().min(1).max(5).optional(),
  })
  .refine((b) => !(b.overrideCooldown && !b.pageId), {
    message: "overrideCooldown applies to one explicitly chosen page: pass pageId",
    path: ["overrideCooldown"],
  })
  .refine((b) => !(b.pageId && b.limit !== undefined), { message: "limit applies only without pageId", path: ["limit"] });

const SCHEDULE_KEYS = ["scheduleEnabled", "scheduleCron", "gscMode", "gscAutoSync"] as const;

export function workspaceActionRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { db } = deps;

  /* ---------------- settings ---------------- */

  app.patch("/workspaces/:ws/settings", async (c) => {
    const { ws } = parseParams(c, WsParams);
    const body = await parseJson(c, SettingsBody);
    const { gscMode, github, sitemapUrl, ...columns } = body;
    await db.transaction(async (tx) => {
      const [workspace] = await tx.select().from(workspaces).where(eq(workspaces.id, ws)).for("update");
      if (!workspace) throw notFound("workspace", ws);
      const set: Partial<typeof workspaces.$inferInsert> = { ...columns };
      if (github) set.githubTarget = github;
      if (sitemapUrl !== undefined) {
        const sitemap = sitemapFor(new URL(workspace.siteUrl), sitemapUrl ?? undefined);
        if (sitemap !== workspace.sitemapUrl) {
          const status = await onboardingStatus(tx, ws, deps.engine?.schema ?? process.env.PGBOSS_SCHEMA ?? "pgboss", !deps.engine?.started);
          if (["queued", "crawling", "extracting_brand"].includes(status.status)) {
            throw new ApiError(409, "setup_conflict", "Wait for website setup to finish before changing its sitemap.");
          }
          set.sitemapUrl = sitemap;
          if (status.status !== "ready") set.lastCrawlAt = null;
        }
      }
      if (Object.keys(set).length) await tx.update(workspaces).set({ ...set, updatedAt: new Date() }).where(eq(workspaces.id, ws));
    });
    if (gscMode !== undefined) await setGscMode(db, ws, gscMode);

    const changed = Object.keys(body).filter((k) => body[k as keyof typeof body] !== undefined);
    let schedules: ScheduleSyncResult | null = null;
    let schedulesNote: string | null = null;
    if (changed.some((k) => (SCHEDULE_KEYS as readonly string[]).includes(k))) {
      const engine = runningEngine(deps);
      if (engine) schedules = await engine.syncSchedules();
      else schedulesNote = "saved; pg-boss schedules are reconciled when a workflow engine next starts (none runs in this process)";
    }
    return c.json({ workspace: await getWorkspaceDetail(db, ws), changed, schedules, schedulesNote });
  });

  /* ---------------- crawl ---------------- */

  app.post("/workspaces/:ws/crawl", async (c) => {
    const { ws } = parseParams(c, WsParams);
    const body = await parseJson(c, CrawlBody);
    const engine = requireEngine(deps, "queue a crawl");
    await requireWorkspace(db, ws);
    let urls: string[] | undefined;
    if (body.urls) {
      try {
        urls = await validateCrawlUrls(db, ws, body.urls);
      } catch (err) {
        throw new ApiError(400, "invalid_urls", err instanceof Error ? err.message : String(err));
      }
    }
    const jobId = await engine.enqueueCrawl(ws, urls ? { urls } : {});
    return c.json(
      { workspaceId: ws, jobId, queued: jobId !== null, scope: urls ? "urls" : "sitemap", urls: urls ?? null },
      202,
    );
  });

  /* ---------------- refresh ---------------- */

  app.post("/workspaces/:ws/refresh", async (c) => {
    const { ws } = parseParams(c, WsParams);
    const body = await parseJson(c, RefreshBody);
    const engine = requireEngine(deps, "start a refresh run");
    const workspace = await requireWorkspace(db, ws);

    const profile = await loadActiveProfile(db, ws);
    if (!profile) {
      throw new ApiError(409, "workspace_not_ready", "Finish website setup to create the brand profile before starting a refresh.");
    }

    await requireCallCapacity(db, ws);
    const started: { runId: string; jobId: string | null; pageId: string; url: string; priority: unknown }[] = [];
    const skipped: { pageId: string; url: string; reasons: string[] }[] = [];
    const warnings: string[] = [];

    const start = async (pageId: string, url: string, overrideCooldown: boolean) => {
      const { runId, jobId } = await engine.createManualRun({ workspaceId: ws, pageId, overrideCooldown });
      const [run] = await db
        .select({ score: refreshRuns.priorityScore, breakdown: refreshRuns.priorityBreakdown })
        .from(refreshRuns)
        .where(eq(refreshRuns.id, runId));
      const excluded = run?.breakdown?.excluded ?? false;
      const reasons = run?.breakdown?.exclusionReasons ?? [];
      const effective = overrideCooldown ? reasons.filter((r) => !r.startsWith("cooldown_until:")) : reasons;
      if (excluded && effective.length) {
        warnings.push(`run ${runId}: the prioritizer excludes this page (${effective.join("; ")}); the prioritizing guard will fail it`);
      }
      started.push({ runId, jobId, pageId, url, priority: run ? { score: run.score, excluded, exclusionReasons: reasons } : null });
    };

    if (body.pageId) {
      const [page] = await db
        .select({ ...getTableColumns(pages), lastNoChangeAt })
        .from(pages)
        .where(and(eq(pages.id, body.pageId), eq(pages.workspaceId, ws)));
      if (!page) throw notFound("page", body.pageId);
      // Refuse up front what the prioritizing guard would refuse anyway (no doomed run, no wasted crawl).
      const violations: string[] = [];
      if (!hasEditableContent(page, profile.profile)) violations.push("page has no editable content");
      const automatic = lockForPath(page.path);
      if (automatic.locked && !page.locked) violations.push(automatic.lockReason ?? "page is locked");
      if (page.locked) violations.push(`page is locked (${page.lockReason ?? "no reason recorded"})`);
      if (lockedPathsFor(profile.profile).includes(page.path)) violations.push(`page path ${page.path} is a locked path`);
      const cooldown = cooldownStatus(page.lastPublishedAt, workspace.cooldownDays, new Date(), page.lastNoChangeAt);
      if (cooldown.inCooldown && !body.overrideCooldown) {
        violations.push(`cooldown: in cooldown until ${cooldown.cooldownEndsAt} (pass overrideCooldown: true to refresh anyway)`);
      }
      if (violations.length) {
        throw new ApiError(422, "guard_violation", `refusing to refresh ${page.path}: ${violations.join("; ")}`, {
          violations,
          cooldown,
        });
      }
      await start(page.id, page.url, body.overrideCooldown ?? false);
    } else {
      const limit = body.limit ?? 1;
      const ranking = await getPriorities(db, ws, { limit, fresh: true });
      warnings.push(...ranking.warnings);
      if (!ranking.selected.length) {
        throw new ApiError(409, "no_candidates", "the prioritizer selected no page to refresh (all excluded or no candidates)", {
          warnings: ranking.warnings,
        });
      }
      for (const sel of ranking.selected) {
        try {
          await start(sel.pageId, sel.url, false);
        } catch (err) {
          if (!(err instanceof RunLockError)) throw err;
          skipped.push({ pageId: sel.pageId, url: sel.url, reasons: [`run_lock: ${err.message}`] });
        }
      }
      if (!started.length) throw new ApiError(409, "run_lock", "every selected page already has an active run", { skipped });
    }
    return c.json({ workspaceId: ws, trigger: "manual", started, skipped, warnings }, 202);
  });

  return app;
}
