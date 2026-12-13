import { and, asc, desc, eq, ilike, inArray, notInArray, or, sql, type SQL } from "drizzle-orm";
import { AUTO_LOCKED_PATHS, compileBannedClaim, type FactCategory } from "@maintouch/shared";
import type { Db } from "../../db/client.js";
import { brandFacts, brandProfiles, pages, proposedRules, refreshHunks, refreshRuns } from "../../db/schema.js";
import { factsProfileIdOf, loadActiveProfile, lockedPathsFor, type ActiveBrandProfile } from "../../refresh/context.js";
import { quoteMatch } from "../../feedback/facts.js";
import { notFound } from "../errors.js";
import { iso, likeEscape, windowTotal } from "../serialize.js";
import { requireWorkspace } from "./workspaces.js";

async function requireActiveProfile(db: Db, workspaceId: string): Promise<ActiveBrandProfile> {
  await requireWorkspace(db, workspaceId);
  const profile = await loadActiveProfile(db, workspaceId);
  if (!profile) throw notFound("active brand profile for workspace", workspaceId);
  return profile;
}

export async function getBrand(db: Db, workspaceId: string) {
  const active = await requireActiveProfile(db, workspaceId);
  const factsOwner = factsProfileIdOf(active);
  const [[row], facts, [rules], [versions]] = await Promise.all([
    db.select().from(brandProfiles).where(eq(brandProfiles.id, active.id)),
    db
      .select({
        category: brandFacts.category,
        n: sql<number>`count(*)::int`,
        verbatim: sql<number>`count(*) filter (where ${brandFacts.verifiedVerbatim})::int`,
        sources: sql<number>`count(distinct ${brandFacts.sourceUrl})::int`,
      })
      .from(brandFacts)
      .where(and(eq(brandFacts.workspaceId, workspaceId), eq(brandFacts.brandProfileId, factsOwner)))
      .groupBy(brandFacts.category)
      .orderBy(brandFacts.category),
    db
      .select({
        pending: sql<number>`count(*) filter (where ${proposedRules.status} = 'pending')::int`,
        accepted: sql<number>`count(*) filter (where ${proposedRules.status} = 'accepted')::int`,
        dismissed: sql<number>`count(*) filter (where ${proposedRules.status} = 'dismissed')::int`,
      })
      .from(proposedRules)
      .where(eq(proposedRules.workspaceId, workspaceId)),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(brandProfiles)
      .where(eq(brandProfiles.workspaceId, workspaceId)),
  ]);
  if (!row) throw notFound("brand profile", active.id);
  const byCategory: Partial<Record<FactCategory, number>> = {};
  for (const f of facts) byCategory[f.category] = f.n;
  return {
    profile: {
      id: row.id,
      version: row.version,
      active: row.active,
      profile: row.profile,
      sourcePageUrls: row.sourcePageUrls,
      extractionModel: row.extractionModel,
      factsProfileId: factsOwner,
      changeNote: row.changeNote,
      createdAt: iso(row.createdAt),
    },
    facts: {
      retired: active.retiredFactIds.length,
      total: facts.reduce((s, f) => s + f.n, 0),
      verifiedVerbatim: facts.reduce((s, f) => s + f.verbatim, 0),
      byCategory,
    },
    rules: rules ?? { pending: 0, accepted: 0, dismissed: 0 },
    versionCount: versions?.n ?? 0,
  };
}

export async function listBrandVersions(db: Db, workspaceId: string) {
  await requireWorkspace(db, workspaceId);
  const rows = await db
    .select()
    .from(brandProfiles)
    .where(eq(brandProfiles.workspaceId, workspaceId))
    .orderBy(desc(brandProfiles.version));
  return {
    items: rows.map((r) => ({
      id: r.id,
      version: r.version,
      active: r.active,
      factsProfileId: factsProfileIdOf(r),
      extractionModel: r.extractionModel,
      changeNote: r.changeNote,
      createdAt: iso(r.createdAt),
      counts: {
        bannedClaims: r.profile.bannedClaims.length,
        allowedClaims: r.profile.allowedClaims.length,
        voiceGuidelines: r.profile.voice.guidelines.length,
        competitorFraming: r.profile.competitorFraming.length,
        lockedPages: r.profile.lockedPages.length,
        lockedSections: r.profile.lockedSections.length,
      },
      profile: r.profile,
    })),
  };
}

export interface FactQuery {
  state?: "active" | "retired";
  q?: string;
  category?: FactCategory;
  limit: number;
  offset: number;
}

export async function searchFacts(db: Db, workspaceId: string, query: FactQuery) {
  const active = await requireActiveProfile(db, workspaceId);
  const conds: SQL[] = [eq(brandFacts.workspaceId, workspaceId), eq(brandFacts.brandProfileId, factsProfileIdOf(active))];
  if (query.state === "retired") conds.push(inArray(brandFacts.id, active.retiredFactIds));
  if (query.state === "active") conds.push(notInArray(brandFacts.id, active.retiredFactIds));
  if (query.category) conds.push(eq(brandFacts.category, query.category));
  const q = query.q?.trim();
  if (q) conds.push(ilike(brandFacts.statement, `%${likeEscape(q)}%`)); // served by brand_facts_statement_trgm_idx
  const rows = await db
    .select({
      id: brandFacts.id,
      category: brandFacts.category,
      statement: brandFacts.statement,
      sourceUrl: brandFacts.sourceUrl,
      evidenceSnippet: brandFacts.evidenceSnippet,
      confidence: brandFacts.confidence,
      verifiedVerbatim: brandFacts.verifiedVerbatim,
      sourcePageId: brandFacts.sourcePageId,
      createdAt: brandFacts.createdAt,
      total: sql<number>`count(*) over()::int`,
    })
    .from(brandFacts)
    .where(and(...conds))
    .orderBy(
      ...(q ? [desc(sql`similarity(${brandFacts.statement}, ${q})`)] : []),
      asc(brandFacts.category),
      asc(brandFacts.sourceUrl),
      asc(brandFacts.id),
    )
    .limit(query.limit)
    .offset(query.offset);
  const total = await windowTotal(rows, query.offset, async () => {
    const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(brandFacts).where(and(...conds));
    return r?.n ?? 0;
  });
  const retired = new Set(active.retiredFactIds);
  const pageIds = [...new Set(rows.map(r => r.sourcePageId))];
  const sources = new Map((await db.select({ id: pages.id, markdown: pages.markdown, hash: pages.contentHash, at: pages.lastCrawledAt, failure: pages.latestFetchFailure, httpStatus: pages.httpStatus })
    .from(pages).where(and(eq(pages.workspaceId, workspaceId), inArray(pages.id, pageIds)))).map(p => [p.id, p]));
  return {
    profileId: active.id,
    factsProfileId: factsProfileIdOf(active),
    items: rows.map(({ total: _t, ...r }) => {
      const source = sources.get(r.sourcePageId);
      return { ...r, createdAt: iso(r.createdAt), retired: retired.has(r.id),
        sourceUnavailable: !source || !!source.failure || source.httpStatus >= 400,
        quoteMatch: source && !source.failure && source.httpStatus < 400 ? quoteMatch(source.markdown, r.evidenceSnippet) : "missing" as const,
        sourceHash: source?.hash ?? null, crawledAt: iso(source?.at) };
    }),
    total,
    limit: query.limit,
    offset: query.offset,
  };
}

export async function getLocked(db: Db, workspaceId: string) {
  await requireWorkspace(db, workspaceId);
  const active = await loadActiveProfile(db, workspaceId);
  const profile = active?.profile ?? null;
  const lockedPaths = lockedPathsFor(profile);
  const profileSectionPaths = [...new Set((profile?.lockedSections ?? []).map((s) => s.path))];
  const rows = await db
    .select({
      id: pages.id,
      url: pages.url,
      path: pages.path,
      title: pages.title,
      pageType: pages.pageType,
      locked: pages.locked,
      lockReason: pages.lockReason,
      lockedSections: pages.lockedSections,
      sections: pages.sections,
    })
    .from(pages)
    .where(
      and(
        eq(pages.workspaceId, workspaceId),
        or(
          eq(pages.locked, true),
          inArray(pages.path, lockedPaths),
          sql`jsonb_array_length(${pages.lockedSections}) > 0`,
          ...(profileSectionPaths.length ? [inArray(pages.path, profileSectionPaths)] : []),
        ),
      ),
    )
    .orderBy(asc(pages.path));

  const autoLocked = new Set<string>(AUTO_LOCKED_PATHS);
  const profilePages = new Set(profile?.lockedPages ?? []);
  const lockedPages = rows
    .filter((p) => p.locked || lockedPaths.includes(p.path))
    .map((p) => ({
      pageId: p.id,
      url: p.url,
      path: p.path,
      title: p.title,
      pageType: p.pageType,
      reasons: [
        ...(autoLocked.has(p.path) ? ["auto_locked_path"] : []),
        ...(profilePages.has(p.path) ? ["brand_profile"] : []),
        ...(p.locked ? [p.lockReason ? `page_flag:${p.lockReason}` : "page_flag"] : []),
      ],
    }));
  const byPath = new Map(rows.map((p) => [p.path, p]));
  const headingOf = (path: string, anchor: string) => byPath.get(path)?.sections.find((s) => s.anchor === anchor)?.heading ?? null;
  const lockedSections = [
    ...rows.flatMap((p) =>
      p.lockedSections.map((anchor) => ({
        pageId: p.id,
        url: p.url,
        path: p.path,
        anchor,
        heading: headingOf(p.path, anchor),
        reason: null as string | null,
        source: "page" as const,
      })),
    ),
    ...(profile?.lockedSections ?? []).map((s) => ({
      pageId: byPath.get(s.path)?.id ?? null,
      url: byPath.get(s.path)?.url ?? null,
      path: s.path,
      anchor: s.anchor,
      heading: headingOf(s.path, s.anchor),
      reason: s.reason,
      source: "brand_profile" as const,
    })),
  ];
  return {
    profileId: active?.id ?? null,
    autoLockedPaths: [...AUTO_LOCKED_PATHS],
    profileLockedPages: profile?.lockedPages ?? [],
    lockedPaths,
    lockedPages,
    lockedSections,
  };
}

export async function getBannedClaims(db: Db, workspaceId: string) {
  const active = await requireActiveProfile(db, workspaceId);
  const accepted = await db
    .select({ id: proposedRules.id, payload: proposedRules.rulePayload, decidedAt: proposedRules.decidedAt })
    .from(proposedRules)
    .where(and(eq(proposedRules.workspaceId, workspaceId), eq(proposedRules.status, "accepted")));
  const ruleByPattern = new Map<string, { id: string; decidedAt: string | null }>();
  for (const r of accepted) {
    const p = r.payload as { op?: unknown; pattern?: unknown } | null;
    if (p && p.op === "add_banned_claim" && typeof p.pattern === "string") {
      ruleByPattern.set(p.pattern, { id: r.id, decidedAt: iso(r.decidedAt) });
    }
  }
  return {
    profileId: active.id,
    version: active.version,
    items: active.profile.bannedClaims.map((pattern) => {
      const compiled = compileBannedClaim(pattern);
      return {
        pattern,
        kind: /^\/[\s\S]+\/[a-z]*$/.test(pattern.trim()) ? ("regex" as const) : ("phrase" as const),
        valid: compiled !== null,
        fromRule: ruleByPattern.get(pattern) ?? null,
      };
    }),
  };
}

export async function listRules(db: Db, workspaceId: string, opts: { status?: "pending" | "accepted" | "dismissed"; limit: number; offset: number }) {
  await requireWorkspace(db, workspaceId);
  const conds: SQL[] = [eq(proposedRules.workspaceId, workspaceId)];
  if (opts.status) conds.push(eq(proposedRules.status, opts.status));
  const rows = await db
    .select({
      rule: proposedRules,
      hunkAnchor: refreshHunks.anchor,
      hunkHeading: refreshHunks.sectionHeading,
      hunkProposedText: refreshHunks.proposedText,
      hunkChangeType: refreshHunks.changeType,
      pageUrl: pages.url,
      pagePath: pages.path,
      total: sql<number>`count(*) over()::int`,
    })
    .from(proposedRules)
    .leftJoin(refreshHunks, eq(refreshHunks.id, proposedRules.sourceHunkId))
    .leftJoin(refreshRuns, eq(refreshRuns.id, proposedRules.sourceRunId))
    .leftJoin(pages, eq(pages.id, refreshRuns.pageId))
    .where(and(...conds))
    .orderBy(desc(proposedRules.createdAt), asc(proposedRules.id))
    .limit(opts.limit)
    .offset(opts.offset);
  const total = await windowTotal(rows, opts.offset, async () => {
    const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(proposedRules).where(and(...conds));
    return r?.n ?? 0;
  });
  return {
    items: rows.map(({ rule, total: _t, ...src }) => ({
      ...rule,
      decidedAt: iso(rule.decidedAt),
      createdAt: iso(rule.createdAt),
      source: {
        runId: rule.sourceRunId,
        hunkId: rule.sourceHunkId,
        pageUrl: src.pageUrl,
        pagePath: src.pagePath,
        anchor: src.hunkAnchor,
        sectionHeading: src.hunkHeading,
        changeType: src.hunkChangeType,
        proposedText: src.hunkProposedText,
      },
    })),
    total,
    limit: opts.limit,
    offset: opts.offset,
  };
}
