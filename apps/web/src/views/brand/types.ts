/**
 * Aliases for the API shapes this view renders, derived from the typed client's return types (no hand-written
 * API types here: `$lib/api` owns them).
 */
import type {
  getBannedClaims,
  getBrand,
  getCmsHealth,
  getHealth,
  getLocked,
  getSchedule,
  listBrandVersions,
  listEvalCases,
  listRules,
  searchFacts,
} from "$lib/api";

type Data<F extends (...args: never[]) => Promise<unknown>> = Awaited<ReturnType<F>>;

export type Health = Data<typeof getHealth>;
export type OfferCopyFinding = NonNullable<Health["siteFindings"]["offerCopy"]>;
export type OfferClassFinding = OfferCopyFinding["classes"][number];
export type Cluster = Health["siteFindings"]["cannibalizationClusters"][number];

export type Brand = Data<typeof getBrand>;
export type BrandProfileDoc = Brand["profile"]["profile"];
export type BrandVersions = Data<typeof listBrandVersions>;
export type BrandVersion = BrandVersions["items"][number];

export type RulesPage = Data<typeof listRules>;
export type Rule = RulesPage["items"][number];
export type EvalCase = Data<typeof listEvalCases>["items"][number];

export type FactsPage = Data<typeof searchFacts>;
export type Fact = FactsPage["items"][number];

export type Locked = Data<typeof getLocked>;
export type BannedClaims = Data<typeof getBannedClaims>;
export type Schedule = Data<typeof getSchedule>;
export type CmsHealth = Data<typeof getCmsHealth>;
