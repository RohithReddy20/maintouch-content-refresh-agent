/** Browser journey using the real app, queues and mirror. Only public HTML and model outputs are fixtures. */
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { closeDb, DEFAULT_DATABASE_URL, getDb, getPool } from "../db/client.js";
import { runMigrations } from "../db/migrate.js";

const adminUrl = new URL(process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL);
if (!["localhost", "127.0.0.1", "[::1]"].includes(adminUrl.hostname) || adminUrl.searchParams.has("host")) {
  throw new Error("Use a local PostgreSQL server for the browser journey.");
}
const admin = new pg.Client({ connectionString: adminUrl.href });
const name = "journey_" + randomUUID().replaceAll("-", "");
const site = "https://roastery.example.org";
const fact = "North Pier roasts coffee in small batches.";
const sentence = "Use clean water to brew coffee.";

let brewingUnavailable = false;

async function fixture(url: string) {
  const { origin, pathname } = new URL(url);
  if (origin !== site) throw new Error("Unexpected fixture origin");
  if (pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /private");
  if (pathname === "/sitemap.xml") return new Response("<urlset>" +
    ["/", "/pricing", "/docs/brewing", "/private", "/retired"].map(p => `<url><loc>${site}${p}</loc></url>`).join("") +
    "</urlset>", { headers: { "content-type": "application/xml" } });
  if (pathname === "/retired" || (brewingUnavailable && pathname === "/docs/brewing")) return new Response(null, { status: 404 });
  const title = pathname === "/" ? "North Pier Coffee" : pathname === "/pricing" ? "Pricing" : "Brewing guide";
  return new Response(`<html><head><title>${title}</title></head><body><main><h1>${title}</h1><p>${fact}</p>
    <h2>Preparation</h2><p>${sentence} Start with freshly roasted beans and store them in an airtight jar before brewing.</p>
    <h2>Storage</h2><p>Keep beans out of direct sunlight. Seal the jar after each use.</p></main></body></html>`,
    { headers: { "content-type": "text/html" } });
}

async function journey() {
  // Import after setting the temporary data directory so the git mirror and keys cannot escape it.
  const { MockProvider } = await import("../llm/mock.js");
  const { cannedJudge } = await import("../refresh/test-fixtures.js");
  const { WorkflowEngine } = await import("../worker/engine.js");
  const { closeEventSubscriber } = await import("../events/bus.js");
  const { createApp } = await import("../server.js");
  const { DbLedgerSink } = await import("../llm/ledger.js");
  await runMigrations();
  const db = getDb();
  const llm = new MockProvider({ ledger: new DbLedgerSink(db), responder: call => {
    if (call.purpose !== "draft_hunks") return;
    const citation = call.cachedContext?.match(/fact:[a-f0-9-]{36}/i)?.[0];
    if (!citation) throw new Error("Expected the saved fact in the draft context.");
    return {
      summary: "Clarify the brewing instructions.", targetQueries: [], hunks: [{
        sectionHeading: "Preparation", anchor: "preparation", changeType: "tighten_structure",
        originalText: sentence, proposedText: "Brew coffee with clean water.",
        rationale: "Make the instruction direct.", evidenceSignals: [citation], citedUrls: [], riskLevel: "low",
      }, {
        sectionHeading: "Storage", anchor: "storage", changeType: "tighten_structure",
        originalText: "Keep beans out of direct sunlight.", proposedText: "Store beans away from direct sunlight.",
        rationale: "Clarify storage instructions.", evidenceSignals: ["page:storage"], citedUrls: [], riskLevel: "low",
      }],
    };
  }, responses: {
    PageFacts: { facts: [{ category: "company", statement: fact, evidenceSnippet: fact, confidence: 1 }] },
    brand_profile_synthesis: {
      brandName: "North Pier", domain: new URL(site).hostname, positioning: fact,
      voice: { toneDescriptors: ["direct"], guidelines: [], excerpts: [] },
      icp: { summary: "Coffee drinkers", roles: [], companyTypes: [], painPoints: [] },
      allowedClaims: [fact], bannedClaims: [], competitorFraming: [], competitors: [], lockedPages: [], lockedSections: [],
    },
    verify_claims: { claims: [{
      hunkIndex: 1, claim: "Store beans away from direct sunlight.", claimType: "other", status: "needs_review",
      sourceUrl: site + "/docs/brewing", evidenceSnippet: "Keep beans out of direct sunlight.", factId: null,
      reasoning: "Confirm the storage advice with the person who wrote the brewing guide.",
    }] },
    judge: cannedJudge(2),
  } });
  const engine = new WorkflowEngine({ db, llm, pollingIntervalSeconds: 0.5, workspaceIds: [],
    crawlFetcherOptions: { minDelayMs: 0, maxRetries: 0, fetchImpl: fixture } });
  const shutdown = new AbortController();
  let app: ReturnType<typeof createApp>;
  const server = serve({ hostname: "127.0.0.1", port: 0, fetch: req => app.fetch(req) });
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing browser test server port");
    const appBaseUrl = "http://127.0.0.1:" + address.port;
    await engine.start();
    app = createApp({ db, llm, engine, appBaseUrl, shutdownSignal: shutdown.signal, log: () => {} });
    app.get("/_test/calls", c => c.json(llm.calls.map(call => call.purpose)));
    // These fixture controls are mounted only on the journey's ephemeral loopback server.
    app.put("/_test/brewing/:status", c => {
      brewingUnavailable = c.req.param("status") === "404";
      return c.json({ brewingUnavailable });
    });
    app.get("/_test/usage", async c => {
      const { rows } = await getPool().query("select daily_calls, (select count(*)::int from llm_cost_ledger) as ledger from workspaces");
      return c.json({ calls: llm.calls.length, sites: rows });
    });
    app.get("*", serveStatic({ root: "../web/dist" }));
    const child = spawn("pnpm", ["--filter", "@maintouch/web", "exec", "playwright", "test", "--config", "playwright.journey.config.ts"],
      { stdio: "inherit", env: { ...process.env, JOURNEY_URL: appBaseUrl } });
    const [code] = await once(child, "exit");
    if (code !== 0) throw new Error("Browser journey failed.");
  } finally {
    shutdown.abort();
    server.close();
    await engine.stop();
    await closeEventSubscriber();
  }
}

await admin.connect();
let created = false;
const temp = await mkdtemp(join(tmpdir(), "content-journey-"));
try {
  await admin.query(`CREATE DATABASE "${name}"`);
  created = true;
  adminUrl.pathname = "/" + name;
  adminUrl.searchParams.delete("database");
  Object.assign(process.env, { DATABASE_URL: adminUrl.href, CONTENT_REFRESH_DATA_DIR: temp,
    LLM_PROVIDER: "mock", NODE_ENV: "test", GITHUB_TOKEN: "", GITHUB_REPO: "" });
  // The fixture never needs the operator's encryption or state-signing keys.
  delete process.env.CONTENT_REFRESH_ENCRYPTION_KEY;
  delete process.env.MAINTOUCH_ENCRYPTION_KEY;
  delete process.env.GSC_OAUTH_STATE_SECRET;
  await journey();
  if (process.argv.includes("--recovery")) {
    const { rehearseRecovery } = await import("./lib/journey-recovery.js");
    await rehearseRecovery(admin, adminUrl, temp);
    const { rehearseUpgrade } = await import("./lib/journey-upgrade.js");
    await rehearseUpgrade(admin, adminUrl, temp);
  }
} finally {
  try {
    await closeDb();
    if (created) await admin.query(`DROP DATABASE "${name}"`);
  } finally {
    await admin.end();
    await rm(temp, { recursive: true, force: true });
  }
}
