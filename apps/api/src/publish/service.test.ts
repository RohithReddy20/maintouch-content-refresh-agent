/**
 * Publish service end to end on a throwaway workspace in the real local Postgres: effective hunks, preconditions,
 * preview, exactly-once publishing under concurrency (real git mirror in a tmp dir), version snapshots, events,
 * rollback (git + webhook), idempotent repeats.
 */
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyHunks,
  renderSectionsMarkdown,
  revisionHash,
  sha256Hex,
  type PageSection,
  type RefreshHunk,
} from "@maintouch/shared";
import { createCmsAdapter } from "../cms/index.js";
import { contentPathFor, renderContentFile, stripFrontMatter } from "../cms/document.js";
import {
  insertRunWithHunks,
  makeTmpDir,
  originGit,
  removeDir,
  startReceiverServer,
  type ReceiverServer,
} from "../cms/test-helpers.js";
import type { CmsAdapter } from "../cms/types.js";
import { getReceiverDocument } from "../cms/webhook-receiver.js";
import { closeDb, getDb } from "../db/client.js";
import { cmsPublications, pages, pageVersions, refreshRuns, webhookDeliveries } from "../db/schema.js";
import { EventSubscriber, type EventEnvelope } from "../events/bus.js";
import { getRun, transition } from "../refresh/state-machine.js";
import { cannedDraft, cleanupFixture, seedFixture, SNIPPETS, type SeededFixture } from "../refresh/test-fixtures.js";
import {
  effectiveHunks,
  idempotencyKeyFor,
  previewRun,
  publishPreconditions,
  publishRun,
  PublishError,
  rollbackPublication,
} from "./service.js";

const db = getDb();
let fx: SeededFixture;
let mirrorRoot: string;
let rx: ReceiverServer;
let subscriber: EventSubscriber;
const events: EventEnvelope[] = [];
let extraPageId: string;

const calls = { publish: 0, rollback: 0 };

/** Spy factory: the real adapters (tmp mirror, in-process receiver) wrapped with call counters. */
const spyFactory: typeof createCmsAdapter = (d, w, t, o) => {
  const real = createCmsAdapter(d, w, t, { ...o, github: { mirrorRoot, mode: "local" }, webhook: { url: rx.url, baseDelayMs: 5 } });
  const spy: CmsAdapter = {
    type: real.type,
    mode: real.mode,
    preview: (r) => real.preview(r),
    publish: async (r) => {
      calls.publish++;
      await new Promise((resolve) => setTimeout(resolve, 50)); // widen the race window for concurrent publishers
      return real.publish(r);
    },
    rollback: (r) => {
      calls.rollback++;
      return real.rollback(r);
    },
    healthCheck: () => real.healthCheck(),
  };
  return spy;
};

const EXTRA_PATH = "/blogs/refresh-playbook";
const EXTRA_SECTIONS: PageSection[] = [
  {
    heading: "",
    anchor: "__intro",
    level: 1,
    order: 0,
    markdown:
      "Content refresh is the cheapest growth lever most SaaS blogs ignore. Teams publish new posts every week while their " +
      "best-performing articles quietly lose rankings to fresher competitors. A disciplined refresh habit protects the traffic you already earned.",
  },
  {
    heading: "Why pages decay",
    anchor: "why-pages-decay",
    level: 2,
    order: 1,
    markdown:
      "Search engines reward freshness for queries where the answer changes over time. Statistics age, screenshots go stale and " +
      "competitors publish newer guides. Rankings slip slowly at first and then fall off a cliff once a fresher page takes the snippet.",
  },
  {
    heading: "What to refresh first",
    anchor: "what-to-refresh-first",
    level: 2,
    order: 2,
    markdown:
      "Start with pages sitting in positions eight to twenty for queries with real impressions. These striking-distance pages need " +
      "small, surgical edits rather than rewrites. Update the facts, answer the question directly and keep every existing link intact.",
  },
];

const hunk = (anchor: string, sectionHeading: string, originalText: string, proposedText: string): RefreshHunk => ({
  sectionHeading,
  anchor,
  changeType: "tighten_structure",
  originalText,
  proposedText,
  rationale: "fixture edit",
  evidenceSignals: [],
  citedUrls: [],
  riskLevel: "low",
});
const VALID = hunk(
  "what-to-refresh-first",
  "What to refresh first",
  "Start with pages sitting in positions eight to twenty for queries with real impressions.",
  "Start with pages sitting in positions eight to twenty for queries that still earn real impressions.",
);
const SECOND = hunk(
  "why-pages-decay",
  "Why pages decay",
  "Statistics age, screenshots go stale and competitors publish newer guides.",
  "Statistics age, screenshots go stale and competitors keep publishing newer guides.",
);

beforeAll(async () => {
  fx = await seedFixture(db);
  mirrorRoot = await makeTmpDir();
  rx = await startReceiverServer(db);
  subscriber = new EventSubscriber(process.env.DATABASE_URL ?? "postgresql://rohith@127.0.0.1:5432/maintouch");
  await subscriber.subscribe(fx.workspaceId, (e) => events.push(e));
  const url = `${fx.site.siteUrl}${EXTRA_PATH}`;
  const markdown = renderSectionsMarkdown("The Content Refresh Playbook", EXTRA_SECTIONS);
  const [row] = await db
    .insert(pages)
    .values({
      workspaceId: fx.workspaceId,
      url,
      path: EXTRA_PATH,
      pageType: "blog",
      title: "The Content Refresh Playbook",
      h1: "The Content Refresh Playbook",
      canonicalUrl: url,
      httpStatus: 200,
      contentHash: sha256Hex(markdown),
      wordCount: markdown.split(/\s+/).length,
      markdown,
      sections: EXTRA_SECTIONS,
      internalLinks: [],
      externalLinks: [],
      rawHtmlBytes: markdown.length * 3,
      lastCrawledAt: new Date(),
    })
    .returning({ id: pages.id });
  extraPageId = row!.id;
});

afterAll(async () => {
  await subscriber?.close();
  await rx?.close();
  await removeDir(mirrorRoot);
  await cleanupFixture(db, fx?.workspaceId);
  await closeDb();
});

async function waitFor<T>(fn: () => T | undefined, ms = 3000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() > until) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 25));
  }
}

const versionsOf = (pageId: string) =>
  db.select().from(pageVersions).where(eq(pageVersions.pageId, pageId)).orderBy(asc(pageVersions.version));

/* ------------------------------------------------------------------ */

describe("publishRun + rollbackPublication — GitHub local mirror", () => {
  let runId: string;
  let hunkIds: string[];
  let publicationId: string;
  let expectedRev: string;
  let before: string;
  let after: string;
  let pageBefore: typeof pages.$inferSelect;
  const EDITED = "Acme monitors your existing pages and suggests a refresh when rankings start to slip.";

  beforeAll(async () => {
    const draft = cannedDraft(fx.site, fx.factId).hunks;
    ({ runId, hunkIds } = await insertRunWithHunks(db, {
      workspaceId: fx.workspaceId,
      pageId: fx.targetPageId,
      hunks: [
        { hunk: draft[0]!, reviewStatus: "approved" },
        { hunk: draft[1]!, reviewStatus: "rejected" },
        { hunk: draft[2]!, reviewStatus: "approved", editedText: EDITED },
      ],
    }));
    [pageBefore] = (await db.select().from(pages).where(eq(pages.id, fx.targetPageId))) as [typeof pages.$inferSelect];
    const effective = [draft[0]!, { ...draft[2]!, proposedText: EDITED }];
    expectedRev = revisionHash(effective);
    before = renderSectionsMarkdown(pageBefore.h1, pageBefore.sections);
    after = renderSectionsMarkdown(pageBefore.h1, applyHunks(pageBefore.sections, effective).sections);
  });

  it("effectiveHunks = approved including signed-off edits (editedText wins), in ordinal order", async () => {
    const eff = await effectiveHunks(db, runId);
    expect(eff.hunkIds).toEqual([hunkIds[0], hunkIds[2]]);
    expect(eff.hunks.map((h) => h.proposedText)).toEqual([cannedDraft(fx.site, fx.factId).hunks[0]!.proposedText, EDITED]);
    expect([eff.pending, eff.rejected]).toEqual([0, 1]);
  });

  it("publishPreconditions passes for an approved, still-current run", async () => {
    expect(await publishPreconditions(db, runId)).toEqual({
      ok: true,
      problems: [],
      warnings: [],
      revisionHash: expectedRev,
      unfinished: [],
      approved: 2,
      pending: 0,
      rejected: 1,
    });
  });

  it("publishRun refuses a run that has not been moved to publishing", async () => {
    const err = await publishRun(db, runId, { adapterType: "github_pr", adapterFactory: spyFactory }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PublishError);
    expect((err as PublishError).status).toBe(409);
    expect(calls.publish).toBe(0);
  });

  it("two concurrent publishers + a later retry publish exactly once", async () => {
    await transition(db, runId, "awaiting_approval", "publishing", { publishAdapter: "github_pr" });
    const opts = { adapterType: "github_pr" as const, adapterFactory: spyFactory };
    const [a, b] = await Promise.all([publishRun(db, runId, opts), publishRun(db, runId, opts)]);
    const c = await publishRun(db, runId, opts);

    expect(calls.publish).toBe(1);
    expect([a.duplicate, b.duplicate].sort()).toEqual([false, true]);
    expect(c.duplicate).toBe(true);
    const key = idempotencyKeyFor(runId, expectedRev, "github_pr");
    for (const o of [a, b, c]) expect(o).toMatchObject({ publicationId: a.publicationId, idempotencyKey: key, externalRef: a.externalRef, adapterType: "github_pr" });
    publicationId = a.publicationId;

    const pubs = await db.select().from(cmsPublications).where(eq(cmsPublications.refreshRunId, runId));
    expect(pubs).toHaveLength(1);
    const pub = pubs[0]!;
    expect(pub).toMatchObject({ status: "published", idempotencyKey: key, revisionHash: expectedRev, error: null });
    expect(pub.externalRef).toMatch(/^[0-9a-f]{40}$/);
    expect(pub.publishedAt).toBeInstanceOf(Date);
    expect(pub.payload).toMatchObject({ revisionHash: expectedRev, hunkIds: [hunkIds[0], hunkIds[2]], mode: "local", details: { mergeSha: pub.externalRef } });

    // One real merge commit in the mirror; the stored diff is the real git diff of the approved/edited hunks only.
    expect((await originGit(mirrorRoot, fx.workspaceId, ["rev-list", "--merges", "--count", "refs/heads/main"])).trim()).toBe("1");
    expect(pub.diff!.startsWith("diff --git a/content/blogs/answer-engine-optimization-guide.md")).toBe(true);
    expect(pub.diff).toContain("+**Which tools help keep content fresh for AI search?**");
    expect(pub.diff).toContain(`+${EDITED}`);
    expect(pub.diff).not.toContain(`-${SNIPPETS.intro2024}`); // rejected hunk is not published
    const live = await originGit(mirrorRoot, fx.workspaceId, ["show", `refs/heads/main:${contentPathFor(pageBefore.path)}`]);
    expect(live).toBe(renderContentFile(pageBefore, after));

    // Version history: pre_publish (n+1) and publish (n+2), linked to the publication.
    const versions = await versionsOf(fx.targetPageId);
    expect(versions.map((v) => [v.version, v.source, v.cmsPublicationId, v.refreshRunId])).toEqual([
      [1, "pre_publish", publicationId, runId],
      [2, "publish", publicationId, runId],
    ]);
    expect(versions[0]!.markdown).toBe(before);
    expect(versions[0]!.contentHash).toBe(sha256Hex(before));
    expect(versions[1]!.markdown).toBe(after);
    expect(stripFrontMatter(live)).toBe(versions[1]!.markdown);

    // Cooldown clock set; the crawl mirror (pages.markdown/contentHash) untouched; run published with the revision.
    const [page] = await db.select().from(pages).where(eq(pages.id, fx.targetPageId));
    expect(page!.lastPublishedAt).toBeInstanceOf(Date);
    expect(Date.now() - page!.lastPublishedAt!.getTime()).toBeLessThan(60_000);
    expect([page!.markdown, page!.contentHash]).toEqual([pageBefore.markdown, pageBefore.contentHash]);
    const run = await getRun(db, runId);
    expect(run).toMatchObject({ state: "published", revisionHash: expectedRev });

    await waitFor(() => events.find((e) => e.type === "publication" && e.runId === runId && e.status === "published"));
  });

  it("preconditions refuse once the run is published", async () => {
    const pre = await publishPreconditions(db, runId);
    expect(pre.ok).toBe(false);
    expect(pre.problems.join(" ")).toContain('run is "published"');
  });

  it("rollbackPublication reverts in git, snapshots the pre-publish markdown and keeps the run published", async () => {
    const out = await rollbackPublication(db, publicationId, { adapterFactory: spyFactory });
    expect(out).toMatchObject({ publicationId, runId, status: "rolled_back", duplicate: false, rollbackVersion: 3, adapterType: "github_pr" });
    expect(out.rollbackRef).toMatch(/^[0-9a-f]{40}$/);
    expect(calls.rollback).toBe(1);

    const [pub] = await db.select().from(cmsPublications).where(eq(cmsPublications.id, publicationId));
    expect(pub).toMatchObject({ status: "rolled_back", rollbackRef: out.rollbackRef });
    const [reverted] = await db.select({ last: pages.lastPublishedAt }).from(pages).where(eq(pages.id, pub!.pageId));
    expect(reverted!.last).toBeNull();
    expect(pub!.rolledBackAt).toBeInstanceOf(Date);
    expect(pub!.payload).toMatchObject({ rollback: { mergeSha: pub!.externalRef, restoredMatchesPrePublish: true } });

    const versions = await versionsOf(fx.targetPageId);
    expect(versions.map((v) => [v.version, v.source])).toEqual([
      [1, "pre_publish"],
      [2, "publish"],
      [3, "rollback"],
    ]);
    expect(versions[2]!.markdown).toBe(versions[0]!.markdown);
    expect(versions[2]!.cmsPublicationId).toBe(publicationId);

    const head = (await originGit(mirrorRoot, fx.workspaceId, ["rev-parse", "refs/heads/main"])).trim();
    expect(head).toBe(out.rollbackRef);
    expect(await originGit(mirrorRoot, fx.workspaceId, ["show", "-s", "--format=%B", head])).toContain(`This reverts commit ${pub!.externalRef}`);
    expect(await originGit(mirrorRoot, fx.workspaceId, ["show", `refs/heads/main:${contentPathFor(pageBefore.path)}`])).toBe(
      renderContentFile(pageBefore, before),
    );
    expect((await getRun(db, runId)).state).toBe("published");
    await waitFor(() => events.find((e) => e.type === "rollback" && e.publicationId === publicationId && e.status === "rolled_back"));
  });

  it("rollback twice and publish after rollback are idempotent no-ops (adapter not called)", async () => {
    const commits = (await originGit(mirrorRoot, fx.workspaceId, ["rev-list", "--count", "refs/heads/main"])).trim();
    const again = await rollbackPublication(db, publicationId, { adapterFactory: spyFactory });
    expect(again).toMatchObject({ duplicate: true, rollbackVersion: 3, status: "rolled_back" });
    const republish = await publishRun(db, runId, { adapterType: "github_pr", adapterFactory: spyFactory });
    expect(republish).toMatchObject({ duplicate: true, publicationId, status: "rolled_back" });
    expect(calls).toEqual({ publish: 1, rollback: 1 });
    expect((await versionsOf(fx.targetPageId)).length).toBe(3);
    expect((await originGit(mirrorRoot, fx.workspaceId, ["rev-list", "--count", "refs/heads/main"])).trim()).toBe(commits);
    expect(await db.select().from(cmsPublications).where(eq(cmsPublications.refreshRunId, runId))).toHaveLength(1);

    const other = await publishRun(db, runId, { adapterType: "webhook", adapterFactory: spyFactory }).catch((e: unknown) => e);
    expect(other).toBeInstanceOf(PublishError);
    expect((other as PublishError).status).toBe(409);
  });

  it("rollbackPublication of an unknown publication is a 404", async () => {
    const err = await rollbackPublication(db, crypto.randomUUID()).catch((e: unknown) => e);
    expect((err as PublishError).status).toBe(404);
  });
});

/* ------------------------------------------------------------------ */

describe("publishPreconditions refusals", () => {
  const check = async (input: Parameters<typeof insertRunWithHunks>[1]) => {
    const { runId } = await insertRunWithHunks(db, input);
    return { runId, pre: await publishPreconditions(db, runId) };
  };

  it("no approved hunks", async () => {
    const { pre } = await check({ workspaceId: fx.workspaceId, pageId: extraPageId, hunks: [{ hunk: SECOND, reviewStatus: "pending" }, { hunk: VALID, reviewStatus: "rejected" }] });
    expect(pre).toMatchObject({ ok: false, approved: 0, pending: 1, rejected: 1, revisionHash: null });
    expect(pre.problems).toContain("no approved hunks to publish");
  });

  it("stale snapshot (page.contentHash changed since drafting) — and publishRun refuses with 422 without calling the adapter", async () => {
    const { runId, pre } = await check({
      workspaceId: fx.workspaceId,
      pageId: extraPageId,
      hunks: [{ hunk: VALID }],
      baseContentHash: "0".repeat(64),
    });
    expect(pre.ok).toBe(false);
    expect(pre.problems).toHaveLength(1);
    expect(pre.problems[0]).toMatch(/^stale snapshot/);

    await transition(db, runId, "awaiting_approval", "publishing", { publishAdapter: "github_pr" });
    const before = calls.publish;
    const err = await publishRun(db, runId, { adapterType: "github_pr", adapterFactory: spyFactory }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PublishError);
    expect((err as PublishError).status).toBe(422);
    expect(calls.publish).toBe(before);
    expect(await db.select().from(cmsPublications).where(eq(cmsPublications.refreshRunId, runId))).toHaveLength(0);
  });

  it("an edited hunk that fails the invariants (banned claim)", async () => {
    const { pre } = await check({
      workspaceId: fx.workspaceId,
      pageId: extraPageId,
      hunks: [
        { hunk: SECOND, reviewStatus: "approved" },
        { hunk: VALID, reviewStatus: "approved", editedText: "Start with striking-distance pages — refreshing them is a guaranteed #1 ranking." },
      ],
    });
    expect(pre.ok).toBe(false);
    expect(pre.approved).toBe(2);
    expect(pre.problems.some((p) => p.startsWith("invariant banned_claims failed for hunk #1"))).toBe(true);
  });

  it("a hunk that no longer applies to the page", async () => {
    const { pre } = await check({
      workspaceId: fx.workspaceId,
      pageId: extraPageId,
      hunks: [{ hunk: hunk("why-pages-decay", "Why pages decay", "This sentence is not on the page.", "Neither is this one.") }],
    });
    expect(pre.ok).toBe(false);
    expect(pre.problems.some((p) => p.includes("does not apply cleanly (original_not_found)"))).toBe(true);
    expect(pre.problems.some((p) => p.startsWith("invariant structure_and_anchor_match failed"))).toBe(true);
  });

  it("a run that is not awaiting approval", async () => {
    const { pre } = await check({ workspaceId: fx.workspaceId, pageId: extraPageId, hunks: [{ hunk: VALID }], state: "drafting" });
    expect(pre.ok).toBe(false);
    expect(pre.problems[0]).toContain('run is "drafting"');
  });
});

/* ------------------------------------------------------------------ */

describe("previewRun + webhook publish/rollback through the service", () => {
  let runId: string;
  let pubId: string;
  const after = () => renderSectionsMarkdown("The Content Refresh Playbook", applyHunks(EXTRA_SECTIONS, [VALID, SECOND]).sections);

  beforeAll(async () => {
    ({ runId } = await insertRunWithHunks(db, {
      workspaceId: fx.workspaceId,
      pageId: extraPageId,
      hunks: [{ hunk: VALID }, { hunk: SECOND }],
    }));
  });

  it("previewRun returns the adapter preview + idempotency key and has no CMS side effects", async () => {
    const commits = (await originGit(mirrorRoot, fx.workspaceId, ["rev-list", "--all", "--count"])).trim();
    const p = await previewRun(db, runId, undefined, { adapterFactory: spyFactory });
    const rev = revisionHash([VALID, SECOND]);
    expect(p).toMatchObject({ adapterType: "github_pr", mode: "local", ok: true, problems: [], revisionHash: rev, approved: 2, pending: 0 });
    expect(p.idempotencyKey).toBe(idempotencyKeyFor(runId, rev, "github_pr"));
    expect(p.after).toBe(after());
    expect(p.diff).toContain(`+${VALID.proposedText}`);
    expect((await originGit(mirrorRoot, fx.workspaceId, ["rev-list", "--all", "--count"])).trim()).toBe(commits);

    const wp = await previewRun(db, runId, "webhook", { adapterFactory: spyFactory });
    expect(wp).toMatchObject({ adapterType: "webhook", target: rx.url, idempotencyKey: idempotencyKeyFor(runId, rev, "webhook") });
  });

  it("publishRun via the webhook adapter: delivery linked to the publication, receiver serves the refreshed page", async () => {
    await transition(db, runId, "awaiting_approval", "publishing", { publishAdapter: "webhook" });
    const out = await publishRun(db, runId, { adapterType: "webhook", adapterFactory: spyFactory });
    pubId = out.publicationId;
    expect(out).toMatchObject({ duplicate: false, adapterType: "webhook", status: "published" });
    const doc = await getReceiverDocument(db, fx.workspaceId, EXTRA_PATH);
    expect(doc).toMatchObject({ markdown: after(), source: "publish", deliveryId: out.externalRef });

    const rows = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.idempotencyKey, out.idempotencyKey));
    expect(rows.map((r) => [r.direction, r.statusCode, r.cmsPublicationId]).sort()).toEqual([
      ["inbound", 200, pubId],
      ["outbound", 200, pubId],
    ]);
    const versions = await versionsOf(extraPageId);
    expect(versions.map((v) => v.source)).toEqual(["pre_publish", "publish"]);
    const [page] = await db.select({ last: pages.lastPublishedAt }).from(pages).where(eq(pages.id, extraPageId));
    expect(page!.last).toBeInstanceOf(Date);
    expect((await db.select({ state: refreshRuns.state }).from(refreshRuns).where(eq(refreshRuns.id, runId)))[0]!.state).toBe("published");
  });

  it("rollbackPublication via the webhook adapter restores the original document at the receiver", async () => {
    const out = await rollbackPublication(db, pubId, { adapterFactory: spyFactory });
    expect(out).toMatchObject({ duplicate: false, status: "rolled_back", adapterType: "webhook" });
    const doc = await getReceiverDocument(db, fx.workspaceId, EXTRA_PATH);
    expect(doc).toMatchObject({ source: "rollback", markdown: renderSectionsMarkdown("The Content Refresh Playbook", EXTRA_SECTIONS) });
    const rb = await db
      .select()
      .from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.cmsPublicationId, pubId), eq(webhookDeliveries.event, "rollback")));
    expect(rb.map((r) => r.direction).sort()).toEqual(["inbound", "outbound"]);
    expect((await rollbackPublication(db, pubId, { adapterFactory: spyFactory })).duplicate).toBe(true);
  });
});

/* ------------------------------------------------------------------ */

describe("crash after the CMS accepted the publish", () => {
  it("the retry re-calls the idempotent adapter, which returns the existing merge instead of publishing twice", async () => {
    const { runId } = await insertRunWithHunks(db, { workspaceId: fx.workspaceId, pageId: extraPageId, hunks: [{ hunk: VALID }] });
    await transition(db, runId, "awaiting_approval", "publishing", { publishAdapter: "github_pr" });
    const crashing: typeof createCmsAdapter = (d, w, t, o) => {
      const real = spyFactory(d, w, t, o);
      return {
        ...real,
        publish: async (r) => {
          await real.publish(r);
          throw new Error("worker crashed after the CMS accepted the publish");
        },
      };
    };
    const err = await publishRun(db, runId, { adapterType: "github_pr", adapterFactory: crashing }).catch((e: unknown) => e);
    expect(String((err as Error).message)).toContain("worker crashed");
    const [failed] = await db.select().from(cmsPublications).where(eq(cmsPublications.refreshRunId, runId));
    expect(failed).toMatchObject({ status: "failed", externalRef: null });
    expect(failed!.error).toContain("worker crashed");
    expect((await getRun(db, runId)).state).toBe("publishing");
    await waitFor(() => events.find((e) => e.type === "publication" && e.runId === runId && e.status === "failed"));

    const liveMerge = (
      await originGit(mirrorRoot, fx.workspaceId, ["log", "refs/heads/main", "--merges", "-F", `--grep=${failed!.idempotencyKey}`, "--format=%H"])
    ).trim();
    expect(liveMerge).toMatch(/^[0-9a-f]{40}$/);
    const merges = (await originGit(mirrorRoot, fx.workspaceId, ["rev-list", "--merges", "--count", "refs/heads/main"])).trim();

    const out = await publishRun(db, runId, { adapterType: "github_pr", adapterFactory: spyFactory });
    expect(out).toMatchObject({ publicationId: failed!.id, duplicate: false, status: "published", externalRef: liveMerge });
    expect((await originGit(mirrorRoot, fx.workspaceId, ["rev-list", "--merges", "--count", "refs/heads/main"])).trim()).toBe(merges);
    const [pub] = await db.select().from(cmsPublications).where(eq(cmsPublications.id, failed!.id));
    expect(pub).toMatchObject({ status: "published", error: null, payload: { details: { reused: true, mergeSha: liveMerge } } });
    expect((await getRun(db, runId)).state).toBe("published");
  });
});
