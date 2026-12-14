/** Optional, bounded model exercise. Run only against a migrated, empty scratch database. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { asc, eq } from "drizzle-orm";
import { BrandProfileSchema, renderSectionsMarkdown, sha256Hex, type PageSection } from "@maintouch/shared";
import { getRunDetail } from "../api/queries/runs.js";
import { closeDb, getDb, type Db } from "../db/client.js";
import { brandFacts, brandProfiles, llmCostLedger, pages, workspaces } from "../db/schema.js";
import { DbLedgerSink } from "../llm/ledger.js";
import { nodeSpawner } from "../llm/subprocess.js";
import { CodexProvider } from "../llm/subscription.js";
import { createRefreshRun } from "../refresh/state-machine.js";
import { executeRefreshRun } from "../refresh/pipeline.js";
import type examples from "../../../../evals/editorial-pilot/cases.json";

type Site = (typeof examples)[number];
const root = resolve(import.meta.dirname, "../../../../evals/editorial-pilot");
const env = { HOME: process.env.HOME, PATH: process.env.PATH };
const model = "gpt-6-luna";

async function seed(db: Db, site: Site) {
  const siteUrl = "https://" + site.domain;
  return db.transaction(async tx => {
    const [ws] = await tx.insert(workspaces).values({
      siteUrl, name: site.name, sitemapUrl: siteUrl + "/sitemap.xml",
      dailyCallLimit: 4, gscMode: "live_oauth", gscAutoSync: false, scheduleEnabled: false,
    }).returning();
    const workspaceId = ws!.id;
    async function save(path: string, title: string, sections: PageSection[], locked: boolean) {
      const url = siteUrl + path;
      const markdown = renderSectionsMarkdown(title, sections);
      const [page] = await tx.insert(pages).values({
        workspaceId, url, path, pageType: locked ? "platform" : "blog", title, h1: title,
        canonicalUrl: url, httpStatus: 200, markdown, sections, contentHash: sha256Hex(markdown),
        wordCount: markdown.split(/\s+/).length, internalLinks: [], externalLinks: [], locked,
        lockedSections: locked ? [] : [sections.at(-1)!.anchor], rawHtmlBytes: 0, lastCrawledAt: new Date(),
      }).returning();
      return page!;
    }
    const article = await save("/blog/guide", site.title, site.sections.map(([heading, markdown], order) => ({
      heading: heading!, markdown: markdown!, order, level: 2, anchor: "section-" + (order + 1),
    })), false);
    const source = await save("/help/reference", site.sourceTitle, [
      { heading: "", markdown: site.source.join("\n\n"), order: 0, level: 1, anchor: "__intro" },
    ], true);
    const [profile] = await tx.insert(brandProfiles).values({
      workspaceId, active: true, version: 1, sourcePageUrls: [source.url], extractionModel: "authored",
      profile: BrandProfileSchema.parse({
        brandName: site.name, domain: site.domain, positioning: site.positioning,
        voice: { toneDescriptors: ["direct"], guidelines: ["Use plain language."], excerpts: [] },
        icp: { summary: site.audience, roles: [], companyTypes: [], painPoints: [] },
        allowedClaims: [], bannedClaims: [], competitorFraming: [], competitors: [], lockedPages: [], lockedSections: [],
      }),
    }).returning();
    await tx.insert(brandFacts).values(site.source.map(statement => ({
      workspaceId, brandProfileId: profile!.id, sourcePageId: source.id, category: "product_capability" as const,
      statement, evidenceSnippet: statement, sourceUrl: source.url, verifiedVerbatim: true, confidence: 1,
    })));
    return { workspaceId, pageId: article.id, original: article.markdown };
  });
}

async function main() {
  assert.deepEqual(process.argv.slice(2), ["--use-chatgpt"], "Requires explicit --use-chatgpt. Up to eight CLI launches.");
  assert.match(process.env.DATABASE_URL ?? "", /^postgresql:\/\/127\.0\.0\.1:\d+\/mt_pilot_[a-z0-9_]+$/, "Use a local mt_pilot_* database");
  const inputs = readFileSync(join(root, "cases.json"), "utf8");
  assert.equal(sha256Hex(inputs), readFileSync(join(root, "SHA256SUMS"), "utf8").split(" ")[0]);
  const sites: Site[] = JSON.parse(inputs);
  assert.equal(sites.length, 2);
  const db = getDb();
  assert.equal((await db.select({ id: workspaces.id }).from(workspaces).limit(1)).length, 0, "Use an empty scratch database");
  const login = spawnSync("codex", ["login", "status"], { env, encoding: "utf8" });
  assert(login.status === 0 && /Logged in using ChatGPT/i.test(login.stdout + login.stderr), "ChatGPT login required");
  const output = resolve(root, "../../.data/reviews/editorial-pilot", new Date().toISOString().replaceAll(":", "-"));
  mkdirSync(output, { recursive: true });
  console.log(output);
  let launches = 0;
  for (const site of sites) {
    const { workspaceId, pageId, original } = await seed(db, site);
    const runId = await createRefreshRun(db, { workspaceId, pageId, trigger: "manual" });
    const events: { input_tokens: number; output_tokens: number; cached_input_tokens?: number; cache_write_input_tokens?: number }[] = [];
    const provider = new CodexProvider({
      command: "codex", model, timeoutMs: 120_000, ledger: new DbLedgerSink(db),
      spawner: async request => {
        assert(++launches <= 8, "Pilot launch limit reached");
        const result = await nodeSpawner({ ...request, env });
        for (const line of result.stdout.split("\n")) {
          if (!line.startsWith("{")) continue;
          const event = JSON.parse(line);
          if (event.type === "turn.completed") events.push(event.usage);
        }
        return result;
      },
    });
    const result = await executeRefreshRun(db, provider, runId, {
      stepOptions: { maxAttempts: 1 }, publishRun: async () => { throw new Error("Delivery disabled"); },
    });
    const detail = await getRunDetail(db, runId);
    const usage = await db.select().from(llmCostLedger).where(eq(llmCostLedger.refreshRunId, runId)).orderBy(asc(llmCostLedger.createdAt));
    const save = (suffix: string, content: unknown) =>
      writeFileSync(join(output, site.name + suffix + ".json"), JSON.stringify(content, null, 2) + "\n");
    save("-result", { result, detail, events, usage });
    save("-review", {
      title: site.title, original, source: site.source, lockedHeading: site.sections.at(-1)![0],
      diff: detail.pageDiff.diff, applyErrors: detail.pageDiff.applyErrors, noChangeReason: detail.run.noChangeReason,
    });
    console.log(site.name, result.state, usage.length, "ledger entries,", events.length, "completed turns");
    assert.ok(result.state === "no_changes" || result.state === "awaiting_approval", "Run incomplete. Check the result before retrying.");
    assert.equal(detail.publications.length, 0);
    const [account] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
    assert.equal(events.length, account!.dailyCalls, "Missing usage event");
    assert.deepEqual(
      [events.reduce((s, e) => s + e.input_tokens, 0), events.reduce((s, e) => s + e.output_tokens, 0),
        events.reduce((s, e) => s + (e.cached_input_tokens ?? 0), 0), events.reduce((s, e) => s + (e.cache_write_input_tokens ?? 0), 0)],
      [usage.reduce((s, e) => s + e.inputTokens + e.cacheReadTokens + e.cacheWriteTokens, 0), usage.reduce((s, e) => s + e.outputTokens, 0),
        usage.reduce((s, e) => s + e.cacheReadTokens, 0), usage.reduce((s, e) => s + e.cacheWriteTokens, 0)],
      "CLI counters differ from the ledger",
    );
  }
}
await main().finally(closeDb);
