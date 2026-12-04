/**
 * Compile-time proof that the web client's hand-written response types (apps/web/src/lib/api/types/*.ts) describe
 * what this API really sends. Type-only: nothing here runs, and `tsc -p apps/api/tsconfig.json` (pnpm typecheck)
 * fails when a web type claims a field, a type or a nullability the API does not produce.
 *
 * Rules:
 * - `Jsonify<T>` is the wire form of a server value: Date → string, functions dropped, arrays / objects recursed.
 * - `Assert<Api, Web>` requires the API's JSON to be assignable to the web type. Web types may omit fields.
 * - jsonb columns the server types as `unknown` become `any`: the web may refine them from the code that writes them,
 *   and every such refinement is pinned below against that writer's type (diffStats, RepairRecord, rule payloads,
 *   regression cases, eval suite results).
 * - `W<Web>` relaxes `createdAt` / `updatedAt` to `string | null`: the server serializes timestamps through
 *   `iso(): string | null` (api/serialize.ts), but those two columns are NOT NULL everywhere, so the web types them
 *   `string`. Every other timestamp keeps the server's nullability.
 * - Route bodies built inline (not a typed query / service result) are asserted piece by piece.
 *
 * The web files are imported with `import type` from types/*.ts, which never import the browser-only http core.
 */
import type { diffStats } from "@maintouch/shared";
import type { CmsHealth } from "../cms/types.js";
import type { listReceiverDocuments, listWebhookDeliveries } from "../cms/webhook-receiver.js";
import type { EvalSuiteResult, runEvalSuite } from "../evals/runner.js";
import type { loadRoundComparison } from "../evals/rounds.js";
import type { NegativeControlSummary as ApiNegativeControlSummary } from "../evals/negative-controls.js";
import type { EvalCaseRow, RegressionCaseInput as ApiRegressionCaseInput, RegressionExpectation } from "../feedback/regression.js";
import type { bulkApprove, rejectRun, ReviewHunkInput, reviewHunk } from "../feedback/review.js";
import type { acceptRule, dismissRule, ProposedRule as ApiProposedRule, ProposedRulePayload } from "../feedback/rules.js";
import type { gscStatus, setGscMode } from "../gsc/status.js";
import type {
  computeHealth,
  DeadLetterSummary as ApiDeadLetterSummary,
  HealthAlert as ApiHealthAlert,
  HealthAlertKind as ApiHealthAlertKind,
  HealthReport as ApiHealthReport,
  HealthSeverity as ApiHealthSeverity,
} from "../health/monitor.js";
import type { CannibalizationCluster as ApiCluster, CannibalizationLink as ApiLink, OfferCopyFinding as ApiOffer } from "../health/site-findings.js";
import type { previewRun, RollbackOutcome } from "../publish/service.js";
import type { RepairRecord as ApiRepairRecord } from "../refresh/drafter.js";
import type {
  DeadLetterJob as ApiDeadLetterJob,
  EngineScheduleInfo,
  EngineStatus,
  RequestPublishResult,
  ScheduleSyncResult as ApiScheduleSyncResult,
} from "../worker/engine.js";
import type { QueueName as ApiQueueName } from "../worker/queues.js";
import type { getBannedClaims, getBrand, getLocked, listBrandVersions, listRules, searchFacts } from "./queries/brand.js";
import type { COST_GROUPS, getCosts } from "./queries/costs.js";
import type { getEvalSuiteRun, getGolden, getNegativeControls, listEvalCases, listEvalSuiteRuns } from "./queries/evals.js";
import type { getPageDetail, listPages } from "./queries/pages.js";
import type { getRunDetail, getRunPublications, getRunSteps, listRuns, publicationOf } from "./queries/runs.js";
import type { getAeo, getCooldowns, getPriorities } from "./queries/signals.js";

import type * as WebBrand from "../../../web/src/lib/api/types/brand.js";
import type * as WebCommon from "../../../web/src/lib/api/types/common.js";
import type * as WebEvals from "../../../web/src/lib/api/types/evals.js";
import type * as WebGsc from "../../../web/src/lib/api/types/gsc.js";
import type * as WebOps from "../../../web/src/lib/api/types/ops.js";
import type * as WebRuns from "../../../web/src/lib/api/types/runs.js";
import type * as WebSignals from "../../../web/src/lib/api/types/signals.js";
import type * as WebHook from "../../../web/src/lib/api/types/webhook.js";

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFn = (...args: any[]) => any;

/** JSON wire form of a server value. `unknown` (untyped jsonb) becomes `any`, see the header. */
export type Jsonify<T> = unknown extends T
  ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
    any
  : T extends Date
    ? string
    : T extends string | number | boolean | null | undefined
      ? T
      : T extends AnyFn
        ? never
        : T extends readonly (infer U)[]
          ? Jsonify<U>[]
          : [keyof T] extends [never]
            ? // `{}` / `object`: a narrowed `unknown` (e.g. `jsonb ?? null`), as untyped as `unknown`.
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              any
            : T extends object
              ? { [K in keyof T as T[K] extends AnyFn ? never : K]: Jsonify<T[K]> }
              : T;

/** createdAt / updatedAt may be null in the server's static type (iso()); see the header. */
type W<T> = T extends readonly (infer U)[]
  ? W<U>[]
  : T extends object
    ? { [K in keyof T]: K extends "createdAt" | "updatedAt" ? T[K] | null : W<T[K]> }
    : T;

/** JSON body of an async query / service. */
type Api<F extends AnyFn> = Jsonify<Awaited<ReturnType<F>>>;

/** Compiles only when the API JSON (first) is assignable to the web type (second). */
type Assert<_Api extends Web, Web> = true;
/** true when both unions are the same set; wrap in Ok<> to enforce. */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Ok<_T extends true> = true;

type Item<T> = T extends readonly (infer U)[] ? U : never;

/* ------------------------------------------------------------------ */
/* runs.ts                                                             */
/* ------------------------------------------------------------------ */

type EvalCaseRefined = "kind" | "source" | "input" | "expectation";

export type RunsContract = [
  Assert<Api<typeof listRuns>, W<WebRuns.RunList>>,
  Assert<Api<typeof getRunDetail>, W<WebRuns.RunDetail>>,
  Assert<Api<typeof getRunSteps>, W<WebRuns.RunSteps>>,
  Assert<Api<typeof getRunPublications>, W<WebRuns.RunPublications>>,
  Assert<Jsonify<ReturnType<typeof publicationOf>>, W<WebCommon.Publication>>,
  Assert<Api<typeof previewRun>, W<WebRuns.PreviewResult>>,
  // draft.diffStats / draft.repair are untyped jsonb on the server; pinned to their writers:
  Assert<Jsonify<ReturnType<typeof diffStats>>, WebRuns.DiffStats>,
  Assert<Jsonify<ApiRepairRecord>, WebRuns.RepairRecord>,
  // review: the hunk row, invariant report, warnings, proposed rule (evalCase refined below)
  Assert<Omit<Api<typeof reviewHunk>, "evalCase">, W<Omit<WebRuns.ReviewHunkResult, "evalCase">>>,
  Assert<WebRuns.ReviewHunkBody, Omit<ReviewHunkInput, "runId" | "hunkId">>,
  // reject writes kind "regression" / source "rejection" (feedback/regression.ts recordRejection):
  Assert<Omit<Jsonify<EvalCaseRow>, EvalCaseRefined>, W<Omit<WebEvals.RegressionCaseRecord, EvalCaseRefined>>>,
  Assert<Jsonify<ApiRegressionCaseInput>, WebEvals.RegressionCaseInput>,
  Assert<Jsonify<RegressionExpectation>, WebEvals.RegressionCaseExpectation>,
  // bulk approve / reject run: route adds runId, override / runId, state
  Assert<Api<typeof bulkApprove>, Omit<WebRuns.BulkApproveResult, "runId" | "override">>,
  Assert<Omit<Api<typeof rejectRun>, "evalCase">, W<Omit<WebRuns.RejectRunResult, "runId" | "state" | "evalCase">>>,
  // publish answers the engine result as is; rollback = outcome + publicationOf(row)
  Assert<Jsonify<RequestPublishResult>, WebRuns.PublishResult>,
  Assert<Jsonify<RollbackOutcome>, Omit<WebRuns.RollbackResult, "publication">>,
];

/* ------------------------------------------------------------------ */
/* brand.ts                                                            */
/* ------------------------------------------------------------------ */

export type BrandContract = [
  Assert<Api<typeof getBrand>, W<WebBrand.BrandProfileView>>,
  Assert<Api<typeof listBrandVersions>, W<WebBrand.BrandVersionList>>,
  Assert<Api<typeof searchFacts>, W<WebBrand.FactSearchResult>>,
  Assert<Api<typeof getLocked>, W<WebBrand.LockedContent>>,
  Assert<Api<typeof getBannedClaims>, W<WebBrand.BannedClaims>>,
  Assert<Api<typeof listRules>, W<WebBrand.RuleList>>,
  Assert<Api<typeof acceptRule>, W<WebBrand.AcceptRuleResult>>,
  Assert<Api<typeof dismissRule>, W<WebBrand.DismissRuleResult["rule"]>>,
  // proposed_rules.rule_payload is untyped jsonb; its writer is proposeRule:
  Assert<Jsonify<ProposedRulePayload>, WebBrand.RulePayload>,
  Ok<Same<ApiProposedRule["ruleType"], WebBrand.RuleType>>,
];

/* ------------------------------------------------------------------ */
/* signals.ts                                                          */
/* ------------------------------------------------------------------ */

type ApiCosts = Api<typeof getCosts>;

export type SignalsContract = [
  Assert<Api<typeof getAeo>, W<WebSignals.AeoView>>,
  Assert<Api<typeof getPriorities>, W<WebSignals.PriorityList>>,
  Assert<Api<typeof getCooldowns>, W<WebSignals.Cooldowns>>,
  // costs: group `meta` is Record<string, unknown> on the server; the web narrows it per groupBy (queries/costs.ts)
  Assert<Omit<ApiCosts, "groups">, Omit<WebSignals.CostBreakdown, "groups">>,
  Assert<Omit<Item<ApiCosts["groups"]>, "meta">, Omit<WebSignals.CostGroup, "meta">>,
  Ok<Same<(typeof COST_GROUPS)[number], WebSignals.CostGroupBy>>,
  Assert<Api<typeof listPages>, W<WebSignals.PageList>>,
  Assert<Api<typeof getPageDetail>, W<WebSignals.PageDetail>>,
];

/* ------------------------------------------------------------------ */
/* ops.ts + gsc.ts                                                     */
/* ------------------------------------------------------------------ */

type ApiAlert = Jsonify<ApiHealthAlert>;
type Evidence<K extends WebOps.HealthAlertKind> = Extract<WebOps.HealthAlert, { kind: K }>["evidence"];
type ApiOfferClass = ApiOffer["classes"][number];
type ApiGsc = Jsonify<Awaited<ReturnType<typeof gscStatus>>>;

export type OpsContract = [
  // health: the route adds `worker`; alerts are asserted below (server evidence is Record<string, unknown>)
  Assert<Omit<Api<typeof computeHealth>, "alerts">, W<Omit<WebOps.HealthReport, "alerts" | "worker">>>,
  Assert<Omit<ApiAlert, "evidence">, Omit<WebOps.HealthAlert, "evidence">>,
  Ok<Same<ApiHealthAlertKind, WebOps.HealthAlertKind>>,
  Ok<Same<ApiHealthSeverity, WebOps.HealthSeverity>>,
  Ok<Same<ApiHealthReport["status"], WebOps.HealthStatus>>,
  Assert<Jsonify<ApiOffer>, WebOps.OfferCopyFinding>,
  Assert<Jsonify<ApiCluster>, WebOps.CannibalizationCluster>,
  // alert evidence, as monitor.ts builds it from the findings / GSC status
  Assert<
    Jsonify<{
      affectedPages: ApiOffer["affectedPages"];
      scannedPages: ApiOffer["scannedPages"];
      pagesWithOfferLanguage: ApiOffer["pagesWithOfferLanguage"];
      classes: (Pick<ApiOfferClass, "class" | "contradictingPages" | "claimedValues" | "referenceValues"> & {
        example: ApiOfferClass["examples"][number] | null;
      })[];
      affectedUrls: ApiOffer["affectedUrls"];
      pricingEvidence: ApiOffer["pricing"]["evidence"];
      routeTo: ApiOffer["routeTo"];
    }>,
    Evidence<"offer_copy_contradiction">
  >,
  Assert<
    Jsonify<
      Pick<ApiCluster, "urls" | "topic" | "sharedQueries" | "sharedHeadings" | "sources" | "runIds" | "primaryUrl" | "primaryBasis"> & {
        links: {
          from: ApiLink["fromUrl"];
          to: ApiLink["toUrl"];
          source: ApiLink["source"];
          candidate: ApiLink["candidate"];
          matched: string;
          similarity: ApiLink["similarity"];
          tokenOverlap: ApiLink["tokenOverlap"];
        }[];
      }
    >,
    Evidence<"cannibalization_cluster">
  >,
  Assert<Pick<ApiGsc, "mode" | "label" | "rowsBySource" | "connected">, Evidence<"gsc_fixture_mode">>,
  Assert<Pick<ApiGsc, "mode" | "oauthConfigured"> & { liveRows: number }, Evidence<"gsc_token_missing">>,
  Assert<{ code: string | null } & Pick<ApiGsc, "lastError" | "tokenExpiresAt" | "lastSyncAt" | "propertyUrl">, Evidence<"gsc_token_expired">>,
  Assert<{ ageDays: number | null; liveRows: number } & Pick<ApiGsc, "lastSyncAt" | "lastError" | "propertyUrl">, Evidence<"gsc_sync_stale">>,
  Assert<Jsonify<ApiHealthReport["crawl"]>["lastCrawlAt"], Evidence<"crawl_stale">["lastCrawlAt"]>,
  Assert<
    { queue: ApiDeadLetterSummary["queue"]; count: ApiDeadLetterSummary["count"]; lastError: string | null } | Record<string, never>,
    Evidence<"jobs_dead_lettered">
  >,
  Assert<Jsonify<ApiDeadLetterSummary>, WebOps.DeadLetterSummary>,
  // reliability / schedule / CMS health / settings: inline route bodies, typed pieces from the engine and adapters
  Assert<Jsonify<EngineStatus["queues"]>, Record<WebOps.QueueName, WebOps.QueueCounts>>,
  Ok<Same<ApiQueueName, WebOps.QueueName>>,
  Assert<Jsonify<EngineScheduleInfo>, WebOps.EngineSchedule>,
  Assert<Jsonify<ApiDeadLetterJob>, WebOps.DeadLetterJob>,
  Assert<Jsonify<CmsHealth>, WebOps.CmsAdapterHealth>,
  Assert<Jsonify<ApiScheduleSyncResult>, WebCommon.ScheduleSyncResult>,
  // gsc
  Assert<Api<typeof gscStatus>, WebGsc.GscStatus>,
  Assert<Api<typeof setGscMode>, WebGsc.GscModeResult["status"]>,
];

/* ------------------------------------------------------------------ */
/* evals.ts                                                            */
/* ------------------------------------------------------------------ */

type ApiSuiteRun = Api<typeof getEvalSuiteRun>;
type ApiCases = Api<typeof listEvalCases>;
type ApiSuiteRuns = Api<typeof listEvalSuiteRuns>;

export type EvalsContract = [
  Assert<Api<typeof getGolden>, W<WebEvals.GoldenView>>,
  Assert<Omit<Api<typeof getNegativeControls>, "latestSuiteRun">, Omit<WebEvals.NegativeControlsView, "latestSuiteRun">>,
  Assert<NonNullable<Api<typeof getNegativeControls>["latestSuiteRun"]>, ApiSuiteRun>,
  Assert<Jsonify<ApiNegativeControlSummary>, WebEvals.NegativeControlSummary>,
  // eval_suite_runs.suites is jsonb string[]; its only writer is runEvalSuite (EvalSuite[]):
  Assert<Omit<ApiSuiteRun, "suites">, W<Omit<WebEvals.EvalSuiteRun, "suites">>>,
  Assert<EvalSuiteResult["suites"], WebEvals.EvalSuiteRun["suites"]>,
  Assert<Jsonify<EvalSuiteResult["summary"]>, WebEvals.EvalSuiteRun["summary"]>,
  Assert<Jsonify<EvalSuiteResult["results"]>, WebEvals.EvalSuiteResults>,
  Assert<Omit<ApiSuiteRuns, "items">, Omit<WebEvals.EvalSuiteRunList, "items">>,
  Assert<Omit<Item<ApiSuiteRuns["items"]>, "suites">, W<Omit<WebEvals.EvalSuiteRunItem, "suites">>>,
  Assert<Api<typeof runEvalSuite>, W<WebEvals.EvalSuiteRunResult>>,
  // cases: kind / source / input / expectation are refined per kind (writers: refresh/pipeline.ts, feedback/regression.ts)
  Assert<Omit<ApiCases, "items">, Omit<WebEvals.EvalCaseList, "items">>,
  Assert<Omit<Item<ApiCases["items"]>, EvalCaseRefined>, W<Omit<WebEvals.EvalCase, EvalCaseRefined>>>,
  Ok<Same<EvalCaseRow["kind"], WebEvals.EvalCaseKind>>,
  Ok<Same<EvalCaseRow["source"], WebEvals.EvalCaseSource>>,
  Assert<Api<typeof loadRoundComparison>, WebEvals.RoundComparison>,
];

/* ------------------------------------------------------------------ */
/* webhook.ts                                                          */
/* ------------------------------------------------------------------ */

export type WebhookContract = [
  Assert<Item<Api<typeof listWebhookDeliveries>>, W<WebHook.WebhookDelivery>>,
  Assert<Item<Api<typeof listReceiverDocuments>>, WebHook.ReceiverDocument>,
];
