/**
 * Brand Context & Rules shapes (apps/api/src/api/queries/brand.ts, src/feedback/rules.ts). Type-only; see ./common.ts
 * for the timestamp convention.
 */
import type { BrandProfile, ChangeType, FactCategory, PageType, RejectionReason } from "@maintouch/shared";
import type { Paginated } from "./common";

/* ------------------------------------------------------------------ */
/* Profile + versions                                                  */
/* ------------------------------------------------------------------ */

/** The active brand_profiles version. */
export interface BrandProfileRecord {
  id: string;
  version: number;
  active: boolean;
  profile: BrandProfile;
  sourcePageUrls: string[];
  extractionModel: string;
  /** Profile version whose brand_facts this version uses (rule-accept versions inherit facts). */
  factsProfileId: string;
  /** Why this version exists, e.g. "accepted proposed rule <id> (…): …"; null for the extracted v1. */
  changeNote: string | null;
  createdAt: string;
}

export interface RuleCounts {
  pending: number;
  accepted: number;
  dismissed: number;
}

/** GET /workspaces/:ws/brand */
export interface BrandProfileView {
  profile: BrandProfileRecord;
  facts: {
    retired: number;
    total: number;
    verifiedVerbatim: number;
    byCategory: Partial<Record<FactCategory, number>>;
  };
  rules: RuleCounts;
  versionCount: number;
}

export interface BrandVersion {
  id: string;
  version: number;
  active: boolean;
  factsProfileId: string;
  extractionModel: string;
  changeNote: string | null;
  createdAt: string;
  counts: {
    bannedClaims: number;
    allowedClaims: number;
    voiceGuidelines: number;
    competitorFraming: number;
    lockedPages: number;
    lockedSections: number;
  };
  profile: BrandProfile;
}

/** Newest version first. */
export interface BrandVersionList {
  items: BrandVersion[];
}

/* ------------------------------------------------------------------ */
/* Facts                                                               */
/* ------------------------------------------------------------------ */

export interface FactItem {
  id: string;
  category: FactCategory;
  statement: string;
  sourceUrl: string;
  /** Verbatim snippet from the source page. */
  evidenceSnippet: string;
  /** 0..1 extraction confidence. */
  confidence: number;
  /** evidenceSnippet was found verbatim in the crawled source text. */
  retired: boolean;
  sourceHash: string | null;
  sourceUnavailable?: boolean;
  crawledAt: string | null;
  quoteMatch: "literal" | "spacing" | "normalized" | "missing";
  verifiedVerbatim: boolean;
  sourcePageId: string;
  createdAt: string;
}

export interface FactSearchResult extends Paginated<FactItem> {
  /** Active profile. */
  profileId: string;
  /** Profile that owns the facts (differs from profileId for rule-accept versions). */
  factsProfileId: string;
}

export interface FactSearchQuery {
  state?: "active" | "retired";
  /** Substring of the statement (ranked by trigram similarity). */
  q?: string;
  category?: FactCategory;
  /** Default 50, max 200. */
  limit?: number;
  offset?: number;
}

/* ------------------------------------------------------------------ */
/* Locked content + banned claims                                      */
/* ------------------------------------------------------------------ */

export interface LockedPage {
  pageId: string;
  url: string;
  path: string;
  title: string;
  pageType: PageType;
  /** "auto_locked_path" | "brand_profile" | "page_flag" | "page_flag:<lock reason>". */
  reasons: string[];
}

export interface LockedSection {
  /** Null when a brand-profile lock names a path that was never crawled. */
  pageId: string | null;
  url: string | null;
  path: string;
  anchor: string;
  /** Section heading on the crawled page, when found. */
  heading: string | null;
  reason: string | null;
  /** "page" = detected at crawl time; "brand_profile" = from the profile (e.g. an accepted rule). */
  source: "page" | "brand_profile";
}

export interface LockedContent {
  /** Active profile; null when the workspace has none yet. */
  profileId: string | null;
  autoLockedPaths: string[];
  profileLockedPages: string[];
  /** Union of auto-locked and profile-locked paths. */
  lockedPaths: string[];
  lockedPages: LockedPage[];
  lockedSections: LockedSection[];
}

export interface BannedClaim {
  pattern: string;
  /** "regex" when written as /…/flags, else a case/whitespace/punctuation-insensitive phrase. */
  kind: "regex" | "phrase";
  /** The pattern compiles. */
  valid: boolean;
  /** The accepted rule that added it, if any. */
  fromRule: { id: string; decidedAt: string | null } | null;
}

export interface BannedClaims {
  profileId: string;
  version: number;
  items: BannedClaim[];
}

/* ------------------------------------------------------------------ */
/* Proposed rules                                                      */
/* ------------------------------------------------------------------ */

export type RuleStatus = "pending" | "accepted" | "dismissed";

/** Values of ProposedRuleRecord.ruleType. */
export type RuleType = "banned_claim" | "locked_section" | "voice_guideline" | "drafting_guideline" | "cannibalization_guideline";

/** Machine-applicable form of a rule (feedback/rules.ts ProposedRulePayload); applied to the profile on accept. */
export type RulePayload =
  | { op: "add_banned_claim"; pattern: string }
  | { op: "add_locked_section"; path: string; anchor: string; reason: string }
  | { op: "add_locked_page"; path: string }
  | { op: "add_voice_guideline"; text: string }
  | { op: "add_competitor_framing"; text: string };

/** A proposed_rules row (what accept / dismiss / reject return). */
export interface ProposedRuleRecord {
  id: string;
  workspaceId: string;
  sourceHunkId: string | null;
  sourceRunId: string | null;
  reasonCode: RejectionReason;
  /** One of RuleType. */
  ruleType: string;
  ruleText: string;
  rulePayload: RulePayload | null;
  reviewerNote: string | null;
  status: RuleStatus;
  /** brand_profiles version created (or already containing the rule) on accept. */
  appliedProfileId: string | null;
  /** Regression eval case recorded for the same rejection. */
  evalCaseId: string | null;
  decidedAt: string | null;
  createdAt: string;
}

/** GET /workspaces/:ws/rules item: the row plus where it came from. */
export interface ProposedRule extends ProposedRuleRecord {
  source: {
    runId: string | null;
    hunkId: string | null;
    pageUrl: string | null;
    pagePath: string | null;
    anchor: string | null;
    sectionHeading: string | null;
    changeType: ChangeType | null;
    /** The rejected hunk's proposed text. */
    proposedText: string | null;
  };
}

export type RuleList = Paginated<ProposedRule>;

export interface RuleListQuery {
  status?: RuleStatus;
  /** Default 100, max 500. */
  limit?: number;
  offset?: number;
}

export interface AcceptRuleResult {
  rule: ProposedRuleRecord;
  /** The profile version now active (a new version unless the profile already contained the rule). */
  profile: { id: string; version: number };
}

export interface DismissRuleResult {
  rule: ProposedRuleRecord;
}
