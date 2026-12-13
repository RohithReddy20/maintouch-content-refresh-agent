import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getDb, closeDb } from "../db/client.js";
import { cmsPublications, pages, workspaces } from "../db/schema.js";
import { createCmsAdapter } from "../cms/index.js";
import { resolveGitHubTarget } from "../cms/github-target.js";
import { insertRunWithHunks } from "../cms/test-helpers.js";
import { previewRun, publishRun, rollbackPublication } from "../publish/service.js";
import { MockProvider } from "../llm/mock.js";
import { dropTestSchema, testEngine, testSchemaName } from "../worker/test-helpers.js";
import { GitHubPrAdapter } from "../cms/github.js";
import type { PublishRequest } from "../cms/types.js";
import { cannedDraft, seedFixture, cleanupFixture, type SeededFixture } from "../refresh/test-fixtures.js";
import { json, testApp } from "./test-helpers.js";

const db = getDb();
const app = testApp(db);
let books: SeededFixture;
let authors: SeededFixture;
const patch = (ws: string, body: unknown) => app.request(`/api/workspaces/${ws}/settings`, {
  method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const stored = async (ws: string) => (await db.select().from(workspaces).where(eq(workspaces.id, ws)))[0]!;
const preview: PublishRequest = {
  runId: "r", workspaceId: "w", idempotencyKey: "k", revisionHash: "rev", before: "Before", after: "After", diff: "",
  page: { pageId: "p", path: "/guides/start", url: "https://example.com/guides/start", h1: "A guide", title: "A guide" },
  hunks: [], summary: "",
};

beforeAll(async () => {
  books = await seedFixture(db);
  authors = await seedFixture(db);
  vi.stubEnv("GITHUB_TOKEN", "server-test-only-token");
  vi.stubEnv("GITHUB_REPO", "operator/legacy");
  vi.stubEnv("GITHUB_BASE_BRANCH", "legacy");
  vi.stubEnv("GITHUB_CONTENT_DIR", "old/content");
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await cleanupFixture(db, books?.workspaceId);
  await cleanupFixture(db, authors?.workspaceId);
  await closeDb();
});

describe("workspace publishing targets and identity", () => {
  it("keeps existing operator defaults and resolves two independent workspace targets without exposing the token", async () => {
    const legacy = await json(await app.request(`/api/workspaces/${books.workspaceId}`));
    expect(legacy).toMatchObject({ github: { mode: "inherit", effectiveMode: "remote", repo: "operator/legacy", baseBranch: "legacy", contentDir: "old/content", tokenConfigured: true } });
    const one = { mode: "remote", repo: "library/books", baseBranch: "production/content", contentDir: "src/routes" };
    const two = { mode: "remote", repo: "publisher/authors", contentDir: "posts" };
    const response = await json(await patch(books.workspaceId, { github: one, name: "Books team" }));
    expect(response).toMatchObject({ workspace: { name: "Books team", github: { ...one, effectiveMode: "remote" } } });
    expect(JSON.stringify(response)).not.toContain("server-test-only-token");
    await json(await patch(authors.workspaceId, { github: two }));
    const bookAdapter = new GitHubPrAdapter(db, await stored(books.workspaceId), { token: "" });
    const authorAdapter = new GitHubPrAdapter(db, await stored(authors.workspaceId), { token: "" });
    await expect(bookAdapter.preview(preview)).rejects.toThrow("GITHUB_TOKEN");
    await expect(authorAdapter.preview(preview)).rejects.toThrow("GITHUB_TOKEN");
    expect(resolveGitHubTarget((await stored(books.workspaceId)).githubTarget)).toMatchObject(one);
    expect(resolveGitHubTarget((await stored(authors.workspaceId)).githubTarget)).toMatchObject(two);
    expect(await bookAdapter.healthCheck()).toMatchObject({ mode: "remote", ok: false, details: { repo: "library/books", contentDir: "src/routes" }, error: expect.stringContaining("GITHUB_TOKEN") });
    await json(await patch(books.workspaceId, { github: { mode: "local" } }));
    expect(new GitHubPrAdapter(db, await stored(books.workspaceId)).mode).toBe("local");
    expect((await stored(authors.workspaceId)).githubTarget).toEqual(two);
  });

  it("rejects unsafe repository targets and accepts only a same-origin sitemap or a reset to the default", async () => {
    for (const github of [
      { mode: "remote", repo: "../repo" }, { mode: "remote", repo: "team/repo?token=x" },
      { mode: "remote", repo: "org/ok", baseBranch: "release/../main" }, { mode: "remote", repo: "org/ok", baseBranch: "a.lock" },
      { mode: "inherit", repo: "other/repo" }, { mode: "local", token: "never-here" },
      ...["../etc", "pages/../.git", "/var/dir", ".github/workflows", "src//docs", "src\\docs", "src/%2e%2e"].map((contentDir) => ({ mode: "local", contentDir })),
    ]) await json(await patch(books.workspaceId, { github }), 400);
    const domain = books.site.siteUrl;
    await json(await patch(books.workspaceId, { sitemapUrl: "https://example.org/elsewhere", name: "Do not save" }), 400);
    expect((await stored(books.workspaceId)).name).toBe("Books team");
    // Legacy fixtures use private example domains; a proper, scoped website can replace or reset its sitemap.
    await db.update(workspaces).set({ siteUrl: `https://${books.workspaceId}.example.org` }).where(eq(workspaces.id, books.workspaceId));
    try {
      const site = `https://${books.workspaceId}.example.org`;
      expect(await json(await patch(books.workspaceId, { sitemapUrl: site + "/index.xml" }))).toMatchObject({ workspace: { sitemapUrl: site + "/index.xml" } });
      expect(await json(await patch(books.workspaceId, { sitemapUrl: null }))).toMatchObject({ workspace: { sitemapUrl: site + "/sitemap.xml" } });
    } finally {
      await db.update(workspaces).set({ siteUrl: domain }).where(eq(workspaces.id, books.workspaceId));
    }
  });

  it("pins the approved repo, branch and content directory across queued work, retry and rollback", async () => {
    const original = { mode: "remote" as const, repo: "books/approved", baseBranch: "prod", contentDir: "site/posts" };
    const later = { mode: "remote" as const, repo: "books/new", baseBranch: "next", contentDir: "docs" };
    const schema = testSchemaName();
    const workspaceId = authors.workspaceId;
    const engine = testEngine(db, { schema, llm: new MockProvider(), workspaceIds: [workspaceId], runWorkers: false });
    const targets: unknown[] = [];
    let fail = true;
    const capture: typeof createCmsAdapter = (_db, workspace, type, options) => {
      const target = resolveGitHubTarget(workspace.githubTarget, options?.github);
      targets.push(target);
      return {
        type, mode: target.mode,
        preview: async (req) => ({ adapterType: type, mode: target.mode, target: target.repo!, diff: req.diff, after: req.after }),
        publish: async (req) => {
          expect(req.diff).toContain("site/posts/");
          if (fail) throw new Error("Temporary provider failure");
          return { adapterType: type, mode: target.mode, externalRef: "recorded-PR-1", details: { repo: target.repo } };
        },
        rollback: async () => ({ rollbackRef: "recorded-revert", details: { repo: target.repo } }),
        healthCheck: async () => ({ adapterType: type, mode: target.mode, ok: true, details: {} }),
      };
    };
    await engine.start();
    try {
      await json(await patch(workspaceId, { github: original }));
      const { runId } = await insertRunWithHunks(db, { workspaceId, pageId: authors.targetPageId, hunks: [{ hunk: cannedDraft(authors.site, authors.factId).hunks[0]! }] });
      vi.stubEnv("GITHUB_TOKEN", "");
      try {
        await expect(engine.requestPublish(runId)).rejects.toMatchObject({ status: 422, message: expect.stringContaining("GITHUB_TOKEN") });
        expect(await db.select().from(cmsPublications).where(eq(cmsPublications.refreshRunId, runId))).toEqual([]);
      } finally {
        vi.stubEnv("GITHUB_TOKEN", "server-test-only-token");
      }
      await engine.requestPublish(runId);
      const [queued] = await db.select().from(cmsPublications).where(eq(cmsPublications.refreshRunId, runId));
      expect(queued).toMatchObject({ status: "pending", payload: { githubTarget: original } });
      expect(JSON.stringify(queued!.payload)).not.toContain("server-test-only-token");
      await json(await patch(workspaceId, { github: later }));
      expect((await previewRun(db, runId, "github_pr", { adapterFactory: capture })).target).toBe(original.repo);
      const options = { adapterType: "github_pr" as const, adapterFactory: capture };
      await expect(publishRun(db, runId, options)).rejects.toThrow("Temporary provider failure");
      fail = false;
      const ok = await publishRun(db, runId, options);
      const reverted = await rollbackPublication(db, ok.publicationId, options);
      expect(reverted.rollbackRef).toBe("recorded-revert");
      expect(targets).toEqual([original, original, original, original]);
    } finally {
      await engine.stop();
      await dropTestSchema(db, schema);
    }
  });

  it("blocks changed destinations before queueing, before first webhook delivery and at rollback", async () => {
    const schema = testSchemaName();
    const workspaceId = books.workspaceId;
    const engine = testEngine(db, { schema, llm: new MockProvider(), workspaceIds: [workspaceId], runWorkers: false });
    const destination = (url: string | null) => db.update(workspaces).set({ webhookUrl: url }).where(eq(workspaces.id, workspaceId));
    const original = "https://receiver.example/approved";
    const other = "https://receiver.example/unrelated";
    const calls: string[] = [];
    const adapterFactory: typeof createCmsAdapter = (_db, site, type) => ({
      type, mode: "signed_webhook",
      preview: async req => ({ adapterType: type, mode: "signed_webhook", target: site.webhookUrl!, diff: req.diff, after: req.after }),
      publish: async () => {
        calls.push(site.webhookUrl!);
        return { adapterType: type, mode: "signed_webhook", externalRef: "ack-1", details: { url: site.webhookUrl! } };
      },
      rollback: async () => {
        calls.push(site.webhookUrl!);
        return { rollbackRef: "ack-2", details: {} };
      },
      healthCheck: async () => ({ adapterType: type, mode: "signed_webhook", ok: true, details: {} }),
    });
    await engine.start();
    try {
      const { runId } = await insertRunWithHunks(db, { workspaceId, pageId: books.targetPageId, hunks: [{ hunk: cannedDraft(books.site, books.factId).hunks[0]! }] });
      await destination(original);
      const { previewToken } = await previewRun(db, runId, "webhook", { adapterFactory });
      const opts = { adapterType: "webhook" as const, adapterFactory };
      await destination(other);
      await expect(engine.requestPublish(runId, { adapterType: "webhook", previewToken })).rejects.toMatchObject({ status: 409 });
      await destination(original);
      await engine.requestPublish(runId, { adapterType: "webhook", previewToken });
      const [queued] = await db.select().from(cmsPublications).where(eq(cmsPublications.refreshRunId, runId));
      expect(queued?.payload).toMatchObject({ webhookBinding: expect.any(String) });
      expect(JSON.stringify(queued?.payload)).not.toContain(original);
      await destination(other);
      await expect(publishRun(db, runId, opts)).rejects.toThrow("destination changed");
      expect(calls).toEqual([]);
      await destination(original);
      const out = await publishRun(db, runId, opts);
      await destination(other);
      await expect(rollbackPublication(db, out.publicationId, opts)).rejects.toThrow("destination changed");
      expect(calls).toEqual([original]);
      await destination(original);
      await rollbackPublication(db, out.publicationId, opts);
      expect(calls).toEqual([original, original]);
    } finally {
      await destination(null);
      await engine.stop();
      await dropTestSchema(db, schema);
    }
  });

  it("keeps settings readable and allows fixing a malformed inherited target", async () => {
    await json(await patch(books.workspaceId, { github: { mode: "inherit" } }));
    vi.stubEnv("GITHUB_REPO", "https://user:private-operator-value@example.com/repo");
    try {
      const result = await json(await app.request(`/api/workspaces/${books.workspaceId}`));
      expect(result).toMatchObject({ github: { mode: "inherit", effectiveMode: "remote", configurationError: expect.any(String), repo: null } });
      expect(JSON.stringify(result)).not.toContain("private-operator-value");
      const old = await stored(books.workspaceId);
      expect(() => new GitHubPrAdapter(db, old)).toThrow();
      expect(await json(await patch(books.workspaceId, { github: { mode: "local" } }))).toMatchObject({ workspace: { github: { effectiveMode: "local", configurationError: null } } });
    } finally {
      vi.stubEnv("GITHUB_REPO", "operator/legacy");
    }
  });

  it("places an exact, explicitly requested page ahead of matching titles in a limited list", async () => {
    const [page] = await db.select().from(pages).where(eq(pages.id, books.targetPageId));
    await db.update(pages).set({ title: `Other page mentioning ${page!.path}` }).where(eq(pages.id, books.pricingPageId));
    const response = await json(await app.request(`/api/workspaces/${books.workspaceId}/pages?q=${encodeURIComponent(page!.path)}&limit=1`));
    expect(response).toMatchObject({ items: [{ id: page!.id }] });
  });
});
