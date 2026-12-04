/** Local aliases for the typed client's shapes (`$lib/api`), so components read like the view's vocabulary. */
import type {
  AeoEngineSlotSummary,
  AeoMatrixCell,
  AeoMatrixRow,
  AeoSample,
  AeoSummary,
  AeoView,
  ExcludedNonCompetitor,
  GscPageSummary,
  GscStatus,
  PriorityItem,
  PriorityList,
} from "$lib/api";

export type AeoData = AeoView;
export type AeoSummaryData = AeoSummary;
export type MatrixRow = AeoMatrixRow;
export type MatrixSlot = AeoMatrixCell;
export type ProbeSample = AeoSample;
export type EngineSlotSummary = AeoEngineSlotSummary;
export type ExcludedName = ExcludedNonCompetitor;

export type PrioritiesData = PriorityList;
export type RankedItem = PriorityItem;
export type Breakdown = PriorityItem["breakdown"];

export type GscStatusData = GscStatus;
export type GscMode = GscStatus["mode"];

export type PageGsc = GscPageSummary;
