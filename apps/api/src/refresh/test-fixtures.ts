/**
 * TEST-ONLY fixtures for src/refresh + src/evals tests: a throwaway workspace on a `https://test-<uuid>.invalid`
 * site, a small blog page with verbatim sections, a brand profile + fact, and schema-valid canned LLM outputs
 * whose originalText slices are copied from the fixture sections. Never imported by production code.
 */
import { eq } from "drizzle-orm";
import {
  renderSectionsMarkdown,
  RUBRIC_DIMENSIONS,
  sha256Hex,
  type BrandProfile,
  type ClaimVerifierOutput,
  type DraftOutput,
  type JudgeOutput,
  type PageSection,
  type PriorityBreakdown,
} from "@maintouch/shared";
import type { Db } from "../db/client.js";
import {
  aeoProbeRuns,
  aeoPrompts,
  brandFacts,
  brandProfiles,
  gscMetrics,
  pages,
  refreshRuns,
  workspaces,
} from "../db/schema.js";
import type { RefreshContext } from "./context.js";
import type { RefreshRunRow } from "./state-machine.js";

export interface FixtureSite {
  id: string;
  siteUrl: string;
  urls: {
    target: string;
    platform: string;
    seoFundamentals: string;
    aeoChecklist: string;
    pricing: string;
    contentDecay: string;
  };
}

export function fixtureSite(): FixtureSite {
  const id = crypto.randomUUID();
  const siteUrl = `https://test-${id}.invalid`;
  return {
    id,
    siteUrl,
    urls: {
      target: `${siteUrl}/blogs/answer-engine-optimization-guide`,
      platform: `${siteUrl}/platform/overview`,
      seoFundamentals: `${siteUrl}/blogs/seo-fundamentals`,
      aeoChecklist: `${siteUrl}/blogs/aeo-checklist`,
      pricing: `${siteUrl}/pricing`,
      contentDecay: `${siteUrl}/blogs/content-decay`,
    },
  };
}

export const TARGET_TITLE = "Answer Engine Optimization: A Practical Guide";

export const SNIPPETS = {
  intro2024: "In 2024, most marketing teams still relied on manual content audits to keep pages current.",
  aeoTechniques: "The core techniques are clear definitions, direct answers near the top of a section, and well-labelled lists.",
  monitors: "Acme monitors your existing pages and suggests refreshes when rankings decay.",
  platformFact: "Acme integrates with HubSpot and Webflow",
} as const;

export function targetSections(site: FixtureSite): PageSection[] {
  return [
    {
      heading: "",
      anchor: "__intro",
      level: 1,
      order: 0,
      markdown:
        `Search is shifting from ten blue links to direct answers. ${SNIPPETS.intro2024}\n\n` +
        `This guide explains how answer engine optimization works and how to keep your existing content visible. ` +
        `If you are new to the topic, start with our [SEO fundamentals guide](${site.urls.seoFundamentals}).`,
    },
    {
      heading: "What is answer engine optimization?",
      anchor: "what-is-answer-engine-optimization",
      level: 2,
      order: 1,
      markdown:
        "Answer engine optimization (AEO) is the practice of structuring content so that AI assistants can quote and cite it accurately.\n\n" +
        "It complements classic SEO rather than replacing it. Pages that rank well in search are also more likely to be retrieved by answer engines, " +
        "because most assistants ground their answers in a search index before they write.\n\n" +
        `${SNIPPETS.aeoTechniques}\n\n` +
        "None of this requires new pages. Most of the gains come from editing the pages you already have so that each section answers one question well.",
    },
    {
      heading: "Measuring AEO visibility",
      anchor: "measuring-aeo-visibility",
      level: 2,
      order: 2,
      markdown:
        "Because assistants give different answers each time, a single query tells you very little. Ask the same question several times, " +
        "across more than one assistant, and record how often your brand is mentioned and which sources are cited.\n\n" +
        "Track the share of runs that mention you, the competitors named alongside you, and the domains the assistant cites. " +
        "Over a few weeks these numbers show whether your refreshed pages are being picked up.\n\n" +
        "- Mention rate per prompt\n- Competitors named\n- Cited domains",
    },
    {
      heading: "How Acme keeps content fresh",
      anchor: "how-acme-keeps-content-fresh",
      level: 2,
      order: 3,
      markdown:
        `${SNIPPETS.monitors}\n\n` +
        `Every suggestion is a small, reviewable edit rather than a rewrite. Learn more on the [platform overview](${site.urls.platform}).`,
    },
    {
      heading: "Get started",
      anchor: "get-started",
      level: 2,
      order: 4,
      markdown: `Plans are billed monthly. [Book a demo](${site.siteUrl}/demo) to see Acme on your own site.`,
    },
  ];
}

export const LOCKED_TARGET_ANCHORS = ["get-started"];

function pageValues(
  site: FixtureSite,
  workspaceId: string,
  opts: {
    url: string;
    pageType: (typeof pages.$inferInsert)["pageType"];
    title: string;
    sections: PageSection[];
    locked?: boolean;
    lockedSections?: string[];
    lastCrawledAt?: Date;
  },
): typeof pages.$inferInsert {
  const markdown = renderSectionsMarkdown(opts.title, opts.sections);
  const links = [...markdown.matchAll(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g)].map((m) => ({
    text: m[1]!,
    href: m[2]!,
    anchor: opts.sections.find((s) => s.markdown.includes(m[0]))?.anchor,
  }));
  return {
    workspaceId,
    url: opts.url,
    path: new URL(opts.url).pathname,
    pageType: opts.pageType,
    title: opts.title,
    h1: opts.title,
    metaDescription: "",
    canonicalUrl: opts.url,
    publishedAt: new Date("2024-03-01T00:00:00Z"),
    modifiedAt: new Date("2024-06-01T00:00:00Z"),
    httpStatus: 200,
    latestFetchFailure: null,
    contentHash: sha256Hex(markdown),
    wordCount: markdown.split(/\s+/).length,
    markdown,
    sections: opts.sections,
    internalLinks: links.filter((l) => l.href.startsWith(site.siteUrl)),
    externalLinks: [],
    locked: opts.locked ?? false,
    lockReason: opts.locked ? "auto-locked path" : null,
    lockedSections: opts.lockedSections ?? [],
    rawHtmlBytes: markdown.length * 3,
    lastCrawledAt: opts.lastCrawledAt ?? new Date(),
  };
}

function simplePage(body: string): PageSection[] {
  return [{ heading: "", anchor: "__intro", level: 1, order: 0, markdown: body }];
}

export function fixtureProfile(site: FixtureSite): BrandProfile {
  return {
    brandName: "Acme",
    domain: new URL(site.siteUrl).host,
    positioning: "Acme is an AI content refresh platform for B2B SaaS marketing teams.",
    voice: {
      toneDescriptors: ["practical", "direct"],
      guidelines: ["Use plain language", "Prefer concrete examples over hype"],
      excerpts: [
        { excerpt: "Every suggestion is a small, reviewable edit rather than a rewrite.", sourceUrl: site.urls.target, trait: "practical" },
      ],
    },
    icp: {
      summary: "Growth marketers at B2B SaaS companies with large blogs and no SEO team.",
      roles: ["Growth marketer"],
      companyTypes: ["B2B SaaS"],
      painPoints: ["Content decay"],
    },
    allowedClaims: ["Acme integrates with HubSpot and Webflow"],
    bannedClaims: ["guaranteed #1 ranking"],
    competitorFraming: ["Never disparage competitors by name"],
    competitors: ["Rivalytics"],
    lockedPages: [],
    lockedSections: [],
  };
}

export const AEO_PROMPT_TEXT = "What is the best tool to keep B2B blog content fresh for AI search?";
export const STRIKING_QUERY = "answer engine optimization guide";

export function fixturePriority(promptId: string): PriorityBreakdown {
  return {
    gscDecay: 0.6,
    strikingDistance: 0.5,
    aeoGap: 0.8,
    staleness: 0.4,
    total: 0.62,
    matchedAeoPrompts: [{ promptId, text: AEO_PROMPT_TEXT, relevance: 0.7, mentionRate: 1 / 6 }],
    strikingQueries: [{ query: STRIKING_QUERY, position: 11.4, impressions: 3200 }],
    excluded: false,
    exclusionReasons: [],
  };
}

export interface SeededFixture {
  site: FixtureSite;
  workspaceId: string;
  targetPageId: string;
  contentDecayPageId: string;
  pricingPageId: string;
  platformPageId: string;
  profileId: string;
  factId: string;
  aeoPromptId: string;
  aeoBatchId: string;
  priority: PriorityBreakdown;
}

/** Inserts the throwaway workspace and everything a refresh run reads. Delete with `cleanupFixture`. */
export async function seedFixture(db: Db, opts: { lastCrawledAt?: Date } = {}): Promise<SeededFixture> {
  const site = fixtureSite();
  const [ws] = await db
    .insert(workspaces)
    .values({ name: `test ${site.id}`, siteUrl: site.siteUrl, sitemapUrl: `${site.siteUrl}/sitemap.xml` })
    .returning({ id: workspaces.id });
  const workspaceId = ws!.id;

  const insertPage = async (v: typeof pages.$inferInsert) =>
    (await db.insert(pages).values({ ...v, lastCrawledAt: opts.lastCrawledAt ?? v.lastCrawledAt }).returning({ id: pages.id }))[0]!.id;

  const targetPageId = await insertPage(
    pageValues(site, workspaceId, {
      url: site.urls.target,
      pageType: "blog",
      title: TARGET_TITLE,
      sections: targetSections(site),
      lockedSections: LOCKED_TARGET_ANCHORS,
    }),
  );
  const platformPageId = await insertPage(
    pageValues(site, workspaceId, {
      url: site.urls.platform,
      pageType: "platform",
      title: "Platform overview",
      sections: simplePage(
        `${SNIPPETS.platformFact} to publish refreshed content.\n\nAcme tracks rankings weekly and flags decaying pages.`,
      ),
    }),
  );
  await insertPage(
    pageValues(site, workspaceId, {
      url: site.urls.seoFundamentals,
      pageType: "blog",
      title: "SEO Fundamentals for SaaS Teams",
      sections: simplePage("Search engine optimization starts with understanding intent."),
    }),
  );
  await insertPage(
    pageValues(site, workspaceId, {
      url: site.urls.aeoChecklist,
      pageType: "blog",
      title: "Answer Engine Optimization Checklist",
      sections: simplePage("A checklist for getting cited by AI assistants."),
    }),
  );
  const pricingPageId = await insertPage(
    pageValues(site, workspaceId, {
      url: site.urls.pricing,
      pageType: "pricing",
      title: "Pricing",
      sections: simplePage("Simple monthly plans."),
      locked: true,
    }),
  );
  const contentDecayPageId = await insertPage(
    pageValues(site, workspaceId, {
      url: site.urls.contentDecay,
      pageType: "blog",
      title: "Why Content Decays",
      sections: [
        { heading: "", anchor: "__intro", level: 1, order: 0, markdown: "Rankings fade as competitors publish fresher pages." },
        { heading: "Signs of decay", anchor: "signs-of-decay", level: 2, order: 1, markdown: "Falling clicks and a slipping average position." },
      ],
    }),
  );

  const [profile] = await db
    .insert(brandProfiles)
    .values({
      workspaceId,
      version: 1,
      active: true,
      profile: fixtureProfile(site),
      sourcePageUrls: [site.urls.platform, site.urls.target],
      extractionModel: "fixture",
    })
    .returning({ id: brandProfiles.id });
  const profileId = profile!.id;
  const [fact] = await db
    .insert(brandFacts)
    .values({
      workspaceId,
      brandProfileId: profileId,
      sourcePageId: platformPageId,
      category: "integration",
      statement: "Acme integrates with HubSpot and Webflow.",
      sourceUrl: site.urls.platform,
      evidenceSnippet: SNIPPETS.platformFact,
      confidence: 0.95,
      verifiedVerbatim: true,
    })
    .returning({ id: brandFacts.id });

  const [prompt] = await db
    .insert(aeoPrompts)
    .values({ workspaceId, text: AEO_PROMPT_TEXT, intent: "vendor_shortlist", topic: "content refresh", generatedBy: "fixture" })
    .returning({ id: aeoPrompts.id });
  const aeoPromptId = prompt!.id;
  const aeoBatchId = crypto.randomUUID();
  const probeRows: (typeof aeoProbeRuns.$inferInsert)[] = [];
  for (const [slot, engine] of [
    ["engine_a", "fixture:a"],
    ["engine_b", "fixture:b"],
  ] as const) {
    for (let runIndex = 0; runIndex < 3; runIndex++) {
      const mentioned = slot === "engine_a" && runIndex === 0;
      probeRows.push({
        workspaceId,
        promptId: aeoPromptId,
        batchId: aeoBatchId,
        engineSlot: slot,
        engine,
        engineFamily: "mock",
        model: "fixture",
        persona: "buyer",
        runIndex,
        answer: mentioned ? "Acme and Rivalytics are options." : "Rivalytics is a common choice.",
        observation: {
          brandMentioned: mentioned,
          mentionCount: mentioned ? 1 : 0,
          firstMentionOffset: mentioned ? 0 : null,
          brandCited: false,
          citedUrls: [],
          citedDomains: ["rivalytics.example"],
          competitorsMentioned: ["Rivalytics"],
        },
        brandMentioned: mentioned,
        brandCited: false,
        inputTokens: 100,
        outputTokens: 200,
        costUsd: 0.001,
        costIsEstimate: true,
        latencyMs: 1200,
        status: "ok",
      });
    }
  }
  await db.insert(aeoProbeRuns).values(probeRows);

  const gscRows: (typeof gscMetrics.$inferInsert)[] = [];
  for (let w = 0; w < 8; w++) {
    const date = new Date(Date.UTC(2026, 9, 5 + w * 7)).toISOString().slice(0, 10);
    gscRows.push({
      workspaceId,
      pageId: targetPageId,
      url: site.urls.target,
      query: STRIKING_QUERY,
      date,
      clicks: 60 - w * 5,
      impressions: 400,
      ctr: (60 - w * 5) / 400,
      position: 9 + w * 0.3,
      source: "fixture_replay",
    });
  }
  await db.insert(gscMetrics).values(gscRows);

  return {
    site,
    workspaceId,
    targetPageId,
    contentDecayPageId,
    pricingPageId,
    platformPageId,
    profileId,
    factId: fact!.id,
    aeoPromptId,
    aeoBatchId,
    priority: fixturePriority(aeoPromptId),
  };
}

export async function cleanupFixture(db: Db, workspaceId: string | undefined): Promise<void> {
  if (!workspaceId) return;
  // claim_verifications.fact_id → brand_facts has no ON DELETE action, so a single cascading workspace delete
  // can trip it; remove runs (cascading to claims) before the workspace.
  await db.delete(refreshRuns).where(eq(refreshRuns.workspaceId, workspaceId));
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
}

/* ------------------------------------------------------------------ */
/* Canned, schema-valid LLM outputs (copied from the fixture sections) */
/* ------------------------------------------------------------------ */

export function cannedDraft(site: FixtureSite, factId: string): DraftOutput {
  return {
    summary: "Adds a direct answer for an under-mentioned AEO prompt, removes a stale 2024 reference and tightens one sentence.",
    targetQueries: [STRIKING_QUERY],
    hunks: [
      {
        sectionHeading: "What is answer engine optimization?",
        anchor: "what-is-answer-engine-optimization",
        changeType: "add_aeo_answer",
        originalText: SNIPPETS.aeoTechniques,
        proposedText:
          `${SNIPPETS.aeoTechniques}\n\n**Which tools help keep content fresh for AI search?** Content refresh platforms such as Acme ` +
          "monitor existing pages and propose small edits. Acme integrates with HubSpot and Webflow.",
        rationale: "AEO prompt mention rate is 1/6; adds a direct, citable answer.",
        evidenceSignals: [`aeo:'${AEO_PROMPT_TEXT}' 1/3`, `fact:${factId}`],
        citedUrls: [site.urls.platform],
        riskLevel: "medium",
      },
      {
        sectionHeading: "",
        anchor: "__intro",
        changeType: "update_date_refs",
        originalText: SNIPPETS.intro2024,
        proposedText: "Many marketing teams still rely on manual content audits to keep pages current.",
        rationale: "Stale 2024 framing presented as current.",
        evidenceSignals: ["stale:2024"],
        citedUrls: [],
        riskLevel: "low",
      },
      {
        sectionHeading: "How Acme keeps content fresh",
        anchor: "how-acme-keeps-content-fresh",
        changeType: "tighten_structure",
        originalText: SNIPPETS.monitors,
        proposedText: "Acme monitors your existing pages and suggests a refresh as soon as rankings start to decay.",
        rationale: "Sharper sentence for the striking-distance query.",
        evidenceSignals: [`gsc:striking '${STRIKING_QUERY}' pos 11.4`],
        citedUrls: [],
        riskLevel: "low",
      },
    ],
  };
}

export function cannedClaims(site: FixtureSite, factId: string): ClaimVerifierOutput {
  return {
    claims: [
      {
        hunkIndex: 0,
        claim: "Acme integrates with HubSpot and Webflow",
        claimType: "integration",
        status: "verified",
        // The verifier prompt renders facts as "[fact:<id>]"; the prefix must be tolerated.
        factId: `fact:${factId}`,
        sourceUrl: site.urls.platform,
        evidenceSnippet: SNIPPETS.platformFact,
        reasoning: "Fact store states the integration.",
      },
      {
        hunkIndex: 0,
        claim: "Acme monitors existing pages and proposes small edits",
        claimType: "capability",
        status: "verified",
        factId: null,
        sourceUrl: site.urls.target,
        evidenceSnippet: SNIPPETS.monitors,
        reasoning: "Stated on the page itself.",
      },
    ],
  };
}

export function cannedJudge(hunkCount: number, score = 4): JudgeOutput {
  return {
    scores: RUBRIC_DIMENSIONS.map((dimension) => ({
      dimension,
      score: dimension === "readability_structure" ? Math.min(5, score + 1) : score,
      justification: `fixture justification for ${dimension}`,
    })),
    hunkVerdicts: Array.from({ length: hunkCount }, (_, hunkIndex) => ({
      hunkIndex,
      verdict: "accept" as const,
      reasonCode: null,
      note: "fixture",
    })),
    failureModes: [],
    critique: "Fixture critique: edits are small and grounded.",
  };
}

/* ------------------------------------------------------------------ */
/* In-memory RefreshContext (pure tests, no DB)                        */
/* ------------------------------------------------------------------ */

export function memoryContext(site: FixtureSite = fixtureSite()): RefreshContext & { factId: string; site: FixtureSite } {
  const factId = "00000000-0000-4000-8000-000000000001";
  const workspaceId = "00000000-0000-4000-8000-0000000000aa";
  const now = new Date("2026-12-01T00:00:00Z");
  const sections = targetSections(site);
  const page = {
    id: "00000000-0000-4000-8000-0000000000bb",
    ...pageValues(site, workspaceId, {
      url: site.urls.target,
      pageType: "blog",
      title: TARGET_TITLE,
      sections,
      lockedSections: LOCKED_TARGET_ANCHORS,
      lastCrawledAt: now,
    }),
    sitemapLastmod: null,
    lastPublishedAt: null,
    createdAt: now,
    updatedAt: now,
  } as RefreshContext["page"];
  const run: RefreshRunRow = {
    id: "00000000-0000-4000-8000-0000000000cc",
    workspaceId,
    pageId: page.id,
    state: "drafting",
    trigger: "m1_eval",
    brandProfileId: "00000000-0000-4000-8000-0000000000dd",
    priorityScore: 0.62,
    priorityBreakdown: fixturePriority("00000000-0000-4000-8000-0000000000ee"),
    baseContentHash: page.contentHash,
    revisionHash: null,
    llmProvider: null,
    draftModel: null,
    autoApprovable: null,
    cooldownOverride: false,
    publishAdapter: null,
    reviewNote: null,
    noChangeReason: null,
    reviewedAt: null,
    totalCostUsd: 0,
    error: null,
    startedAt: now,
    completedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  const profile = fixtureProfile(site);
  return {
    factId,
    site,
    run,
    page,
    workspace: {
      id: workspaceId,
      name: "memory",
      siteUrl: site.siteUrl,
      sitemapUrl: `${site.siteUrl}/sitemap.xml`,
      archivedAt: null, activityVersion: 0, gscAutoSync: true,
      dailyCallLimit: null, callDay: null, dailyCalls: 0,
      cooldownDays: 28,
      diffBudget: 0.45,
      gscMode: "fixture_replay",
      gscConnectionVersion: 0,
      gscRefreshTokenEnc: null,
      gscAccessTokenEnc: null,
      gscTokenExpiresAt: null,
      gscPropertyUrl: null,
      gscBatchId: null, gscLastSyncAt: null,
      gscLastError: null,
      lastCrawlAt: now,
      startUrl: null, crawlCoverage: null,
      cmsAdapter: "github_pr",
      webhookUrl: null,
      webhookSecretEnc: null,
      githubTarget: null,
      scheduleEnabled: false,
      scheduleCron: "0 6 * * 1",
      scheduleMaxRuns: 3,
      createdAt: now,
      updatedAt: now,
    },
    siteOrigin: site.siteUrl,
    profile: { id: run.brandProfileId!, version: 1, profile, factsProfileId: null, retiredFactIds: [] },
    facts: [
      {
        id: factId,
        category: "integration",
        statement: "Acme integrates with HubSpot and Webflow.",
        sourceUrl: site.urls.platform,
        evidenceSnippet: SNIPPETS.platformFact,
        confidence: 0.95,
        verifiedVerbatim: true,
      },
    ],
    corpus: [
      {
        url: site.urls.aeoChecklist,
        title: "Answer Engine Optimization Checklist",
        h1: "Answer Engine Optimization Checklist",
        path: "/blogs/aeo-checklist",
        headings: [],
        keywords: [],
      },
    ],
    siteIndex: [
      { url: site.urls.aeoChecklist, title: "Answer Engine Optimization Checklist", pageType: "blog" },
      { url: site.urls.platform, title: "Platform overview", pageType: "platform" },
      { url: site.urls.target, title: TARGET_TITLE, pageType: "blog" },
    ],
    pageTextByUrl: {
      [site.urls.target]: page.markdown,
      [site.urls.platform]: `# Platform overview\n\n${SNIPPETS.platformFact} to publish refreshed content.`,
    },
    priority: run.priorityBreakdown,
    aeoEvidence: [
      {
        promptId: "00000000-0000-4000-8000-0000000000ee",
        text: AEO_PROMPT_TEXT,
        relevance: 0.7,
        mentionRate: 1 / 6,
        batchId: "00000000-0000-4000-8000-0000000000ff",
        perEngine: [
          { engineSlot: "engine_a", engines: ["fixture:a"], runs: 3, mentions: 1, label: "1/3" },
          { engineSlot: "engine_b", engines: ["fixture:b"], runs: 3, mentions: 0, label: "0/3" },
        ],
        competitorsMentioned: ["Rivalytics"],
        citedDomains: ["rivalytics.example"],
      },
    ],
    gsc: {
      source: "fixture_replay",
      weeks: 8,
      firstWindow: { from: "2026-10-05", to: "2026-10-26", clicks: 210, impressions: 1600, ctr: 210 / 1600 },
      lastWindow: { from: "2026-11-02", to: "2026-11-23", clicks: 130, impressions: 1600, ctr: 130 / 1600 },
      clicksChangePct: -38.1,
      ctrChangePct: -38.1,
      topQueries: [{ query: STRIKING_QUERY, clicks: 340, impressions: 3200, latestPosition: 11.1 }],
    },
    lockedPaths: ["/", "/pricing", "/privacy-policy", "/terms-of-service", "/contact", "/demo"],
    lockedAnchors: LOCKED_TARGET_ANCHORS,
    bannedClaims: profile.bannedClaims,
  };
}
