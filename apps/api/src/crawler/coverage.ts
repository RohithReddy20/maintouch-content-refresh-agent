/** Bounded diagnostics for the latest attempt. Older pages are retained, never silently counted as fresh. */
export interface CrawlCoverage {
  startedAt: string;
  discovered: number;
  stored: number;
  failed: number;
  blocked: number;
  omitted: number;
  issues: { url: string; reason: string }[];
}
