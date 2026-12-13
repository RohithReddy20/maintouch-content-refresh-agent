/**
 * Crawl jobs through the engine against a real local HTTP site (robots.txt + sitemap + HTML), using the same
 * polite, robots-aware fetcher as M1. Real Postgres + real pg-boss (isolated schema); throwaway fixture workspace
 * re-pointed at the local server.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { and, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeDb, getDb } from "../db/client.js";
import { pages, workspaces } from "../db/schema.js";
import type { EventEnvelope } from "../events/bus.js";
import { NonRetryableError } from "../refresh/state-machine.js";
import { cleanupFixture, seedFixture, type SeededFixture } from "../refresh/test-fixtures.js";
import type { WorkflowEngine } from "./engine.js";
import { QUEUES } from "./queues.js";
import { collectEvents, dropTestSchema, FixtureLlm, testEngine, testSchemaName, waitFor } from "./test-helpers.js";

const db = getDb();
const schema = testSchemaName();
const llm = new FixtureLlm();
let fx: SeededFixture;
let server: Server;
let origin: string;
let api: WorkflowEngine;
let worker: WorkflowEngine;
const events: EventEnvelope[] = [];
let closeEvents: () => Promise<void> = async () => {};
const hits: string[] = [];
let postABody = "The first version of this article explains the basics.";

function article(title: string, body: string): string {
  return `<!doctype html><html><head><title>${title}</title><meta name="description" content="${title}"></head>
<body><main><article><h1>${title}</h1><h2>Overview</h2><p>${body}</p><p>${"More words about the topic. ".repeat(20)}</p></article></main></body></html>`;
}

function route(path: string): { status: number; type: string; body: string } {
  if (path === "/robots.txt") return { status: 200, type: "text/plain", body: "User-agent: *\nDisallow: /private\n" };
  if (path === "/sitemap.xml") {
    const urls = ["/", "/blogs/post-a", "/blogs/post-b", "/private/secret"];
    return {
      status: 200,
      type: "application/xml",
      body: `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls
        .map((u) => `<url><loc>${origin}${u}</loc><lastmod>2026-11-01</lastmod></url>`)
        .join("")}</urlset>`,
    };
  }
  if (path === "/") return { status: 200, type: "text/html", body: article("Home", "Welcome to the local test site.") };
  if (path === "/blogs/post-a") return { status: 200, type: "text/html", body: article("Post A", postABody) };
  if (path === "/blogs/post-b") return { status: 200, type: "text/html", body: article("Post B", "Another article.") };
  return { status: 404, type: "text/plain", body: "not found" };
}

async function localPages() {
  return db
    .select({ url: pages.url, contentHash: pages.contentHash, markdown: pages.markdown })
    .from(pages)
    .where(and(eq(pages.workspaceId, fx.workspaceId), like(pages.url, `${origin}%`)));
}

async function waitForJob(e: WorkflowEngine, jobId: string) {
  return waitFor(
    async () => {
      const [j] = await e.pgBoss!.findJobs(QUEUES.crawl, { id: jobId });
      return j && ["completed", "failed"].includes(j.state) ? j : null;
    },
    { what: `crawl job ${jobId}` },
  );
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    hits.push(path);
    const r = route(path);
    res.writeHead(r.status, { "content-type": r.type });
    res.end(r.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  fx = llm.add(await seedFixture(db));
  await db
    .update(workspaces)
    .set({ siteUrl: origin, sitemapUrl: `${origin}/sitemap.xml`, lastCrawlAt: null })
    .where(eq(workspaces.id, fx.workspaceId));
  ({ close: closeEvents } = await collectEvents(fx.workspaceId, events));

  const base = { schema, llm: llm.provider, workspaceIds: [fx.workspaceId], crawlFetcherOptions: { minDelayMs: 5, maxRetries: 0, fetchImpl: fetch } };
  api = testEngine(db, { ...base, runWorkers: false });
  worker = testEngine(db, base);
  await api.start();
});

afterAll(async () => {
  for (const e of [api, worker]) await e?.stop({ graceful: false }).catch(() => undefined);
  await closeEvents();
  await cleanupFixture(db, fx?.workspaceId);
  await dropTestSchema(db, schema);
  await new Promise((r) => server?.close(r));
  await closeDb();
});

describe("crawl jobs", () => {
  let fullJobId: string;

  it("refuses off-site URLs before anything is queued", async () => {
    await expect(api.enqueueCrawl(fx.workspaceId, { urls: ["/blogs/post-a", "https://evil.example/steal"] })).rejects.toBeInstanceOf(
      NonRetryableError,
    );
    const otherPort = new URL(origin);
    otherPort.port = otherPort.port === "8000" ? "8001" : "8000";
    const credentials = new URL(origin);
    credentials.username = "test";
    for (const target of [otherPort, credentials]) {
      await expect(api.enqueueCrawl(fx.workspaceId, { urls: [target.href] })).rejects.toBeInstanceOf(NonRetryableError);
    }
    expect(await api.pgBoss!.findJobs(QUEUES.crawl, { key: fx.workspaceId })).toEqual([]);
  });

  it("does not mistake a queued setup retry for a requested full recrawl", async () => {
    const setupId = await db.transaction((tx) => api.enqueueOnboarding(fx.workspaceId, tx));
    const recrawlId = await api.enqueueCrawl(fx.workspaceId);
    expect(recrawlId).toBeTruthy();
    expect(recrawlId).not.toBe(setupId);
    await api.pgBoss!.deleteJob(QUEUES.crawl, [setupId, recrawlId!]);
  });

  it("de-duplicates a waiting full crawl for the same site", async () => {
    const [one, two] = await Promise.all([api.enqueueCrawl(fx.workspaceId), api.enqueueCrawl(fx.workspaceId)]);
    fullJobId = one!;
    expect(two).toBe(fullJobId);
    expect(fullJobId).toMatch(/^[0-9a-f-]{36}$/);
    expect(await api.enqueueCrawl(fx.workspaceId)).toBe(fullJobId);
    expect(await api.pgBoss!.findJobs(QUEUES.crawl, { key: fx.workspaceId })).toHaveLength(1);
  });

  it(
    "a full crawl stores the site's pages politely (robots.txt honoured), stamps last_crawl_at and emits crawl events",
    async () => {
      await worker.start();
      const job = await waitForJob(worker, fullJobId);
      expect(job.state).toBe("completed");
      expect(job.output).toMatchObject({ mode: "full", pages: 3, failed: [] });
      expect(hits).not.toContain("/private/secret");
      expect(hits.indexOf("/robots.txt")).toBeLessThan(hits.indexOf("/blogs/post-a"));
      expect((await localPages()).map((p) => p.url).sort()).toEqual([`${origin}/`, `${origin}/blogs/post-a`, `${origin}/blogs/post-b`]);
      const [ws] = await db.select({ lastCrawlAt: workspaces.lastCrawlAt }).from(workspaces).where(eq(workspaces.id, fx.workspaceId));
      expect(ws!.lastCrawlAt).toBeInstanceOf(Date);

      const crawlEvents = await waitFor(
        async () => {
          const c = events.filter((e) => e.type === "crawl");
          return c.some((e) => e.type === "crawl" && e.status === "finished") ? c : null;
        },
        { what: "crawl finished event" },
      );
      expect(crawlEvents.map((e) => (e.type === "crawl" ? [e.status, e.pages] : null))).toEqual([
        ["started", undefined],
        ["finished", 3],
      ]);
      expect(events.some((e) => e.type === "job" && e.queue === QUEUES.crawl && e.jobId === fullJobId && e.status === "queued")).toBe(true);
    },
    30_000,
  );

  it(
    "a URL re-crawl refreshes just that page and leaves last_crawl_at alone",
    async () => {
      const [before] = await db.select({ lastCrawlAt: workspaces.lastCrawlAt }).from(workspaces).where(eq(workspaces.id, fx.workspaceId));
      const oldA = (await localPages()).find((p) => p.url === `${origin}/blogs/post-a`)!;
      const oldB = (await localPages()).find((p) => p.url === `${origin}/blogs/post-b`)!;
      postABody = "The second version adds a section on answer engines and refreshed statistics.";
      hits.length = 0;

      const jobId = (await worker.enqueueCrawl(fx.workspaceId, { urls: ["/blogs/post-a"] }))!;
      const job = await waitForJob(worker, jobId);
      expect(job.state).toBe("completed");
      expect(job.output).toMatchObject({ mode: "urls", pages: 1, failed: [] });
      expect(hits).toEqual(["/robots.txt", "/blogs/post-a"]); // fresh polite fetcher per job: robots first, then the page

      const after = await localPages();
      const newA = after.find((p) => p.url === `${origin}/blogs/post-a`)!;
      expect(newA.contentHash).not.toBe(oldA.contentHash);
      expect(newA.markdown).toContain("answer engines");
      expect(after.find((p) => p.url === `${origin}/blogs/post-b`)!.contentHash).toBe(oldB.contentHash);
      const [ws] = await db.select({ lastCrawlAt: workspaces.lastCrawlAt }).from(workspaces).where(eq(workspaces.id, fx.workspaceId));
      expect(ws!.lastCrawlAt).toEqual(before!.lastCrawlAt);
    },
    30_000,
  );
});
