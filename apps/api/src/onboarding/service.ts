import { eq, sql } from "drizzle-orm";
import { checkProviderReadiness } from "../llm/readiness.js";
import { MAX_SOURCES } from "./preview.js";
import { extractBrandContext } from "../brand/extract.js";
import { notFound } from "../api/errors.js";
import type { PoliteFetcher } from "../crawler/fetcher.js";
import type { Db } from "../db/client.js";
import { brandProfiles, pages, workspaces } from "../db/schema.js";
import type { LlmProvider } from "../llm/types.js";
import type { DbExecutor } from "../refresh/state-machine.js";
import { runCrawlJob } from "../worker/crawl.js";
import { latestWorkspaceJob } from "../worker/workspace-job.js";
import { QUEUES } from "../worker/queues.js";

export type OnboardingPhase = "pending" | "queued" | "crawling" | "preview" | "extracting_brand" | "ready" | "failed";

export interface OnboardingStatus {
  workspaceId: string;
  status: OnboardingPhase;
  pageCount: number;
  brandProfileId: string | null;
  jobId: string | null;
  error: string | null;
  sourceIds?: string[];
}

/** Existing workspaces and restarted workers use the same durable checkpoints as a new website. */
async function checkpoints(db: DbExecutor, workspaceId: string) {
  const [workspace] = await db.select({
    lastCrawlAt: workspaces.lastCrawlAt,
    pageCount: sql<number>`(select count(*)::int from ${pages} where ${pages.workspaceId} = ${workspaceId})`,
    brandProfileId: sql<string | null>`(select ${brandProfiles.id} from ${brandProfiles}
      where ${brandProfiles.workspaceId} = ${workspaceId} and ${brandProfiles.active}
      order by ${brandProfiles.version} desc limit 1)`,
  }).from(workspaces).where(eq(workspaces.id, workspaceId));
  if (!workspace) throw notFound("workspace", workspaceId);
  return workspace;
}

export async function onboardingStatus(
  db: DbExecutor,
  workspaceId: string,
  queueSchema: string,
  checkQueueExists = false,
): Promise<OnboardingStatus> {
  // Read the job first. A completed job implies that the profile is visible in the next statement.
  const job = await latestWorkspaceJob<{ sourceIds?: string[] }>(db, queueSchema, QUEUES.crawl, workspaceId, { data: { initialize: true }, checkQueueExists });
  const { lastCrawlAt, pageCount, brandProfileId } = await checkpoints(db, workspaceId);
  const result: OnboardingStatus = { workspaceId, status: "pending", pageCount, brandProfileId, jobId: job?.id ?? null, error: null };
  if (pageCount && brandProfileId) return { ...result, status: "ready" };
  if (lastCrawlAt && pageCount) result.status = "preview";
  if (!job) return result;
  if (job.data.sourceIds) result.sourceIds = job.data.sourceIds;
  if (job.state === "failed" || job.state === "cancelled") {
    result.status = "failed";
    result.error = job.error ?? (job.state === "cancelled" ? "Website setup was cancelled." : "Website setup failed.");
  } else if (job.state === "active") {
    result.status = job.data.sourceIds ? "extracting_brand" : "crawling";
  } else if (job.state === "created" || job.state === "retry") {
    result.status = "queued";
    result.error = job.error;
  }
  return result;
}

/** The crawl queue serializes setup with ordinary crawls of this workspace, including across worker processes. */
export async function initializeWorkspace(
  db: Db,
  llm: LlmProvider,
  workspaceId: string,
  opts: { sourceIds?: string[]; fetcher: PoliteFetcher; log: (message: string) => void },
) {
  const before = await checkpoints(db, workspaceId);
  if (before.pageCount && before.brandProfileId) return { profileId: before.brandProfileId };
  if (!opts.sourceIds) {
    await runCrawlJob(db, workspaceId, opts);
    return { preview: true };
  }
  if (!before.lastCrawlAt || !before.pageCount) throw new Error("Import pages before building a profile.");
  const readiness = await checkProviderReadiness(llm.name);
  if (readiness.status === "unavailable") throw new Error(readiness.detail);
  return extractBrandContext(db, llm, workspaceId, {
    sourceIds: opts.sourceIds, maxPages: MAX_SOURCES, concurrency: 1, log: opts.log,
  });
}
