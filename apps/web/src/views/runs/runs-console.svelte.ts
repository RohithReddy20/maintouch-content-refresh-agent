/**
 * Data for the Runs & Reliability console: one resource per API read, plus the live-event routing that refetches
 * exactly what an event can have changed. Events carry ids and states only, so every update is a REST refetch.
 */
import {
  getApiHealth,
  findWorkspaceRun,
  getCmsHealth,
  getCooldowns,
  getCosts,
  getHealth,
  getReliability,
  getRunPublications,
  getRunSteps,
  getSchedule,
  listReceiverDocuments,
  listRuns,
  listWebhookDeliveries,
  type LiveEventEnvelope,
  type LiveEventType,
} from "$lib/api";
import { resource, type Resource } from "$lib/resource.svelte";
import { router } from "$lib/router.svelte";
import { activeLocks } from "./console";
import type { CostGroupBy, Publication, RunListItem } from "./types";

/** Every event type the console reacts to. */
export const CONSOLE_EVENTS: readonly LiveEventType[] = [
  "job",
  "crawl",
  "run.created",
  "run.state",
  "run.step",
  "publication",
  "rollback",
  "health",
];

/** Run states whose runs can own a CMS publication (a failed run may have failed while publishing). */
const PUBLISHABLE_STATES: ReadonlySet<string> = new Set(["publishing", "published", "failed"]);
const MAX_PUBLICATION_RUNS = 20;

export interface JobNote {
  queue: string;
  status: "queued" | "failed" | "completed";
  error?: string;
  at: string;
}

export interface CrawlNote {
  status: "started" | "finished" | "failed";
  pages?: number;
  error?: string;
  at: string;
}

export class RunsConsole {
  readonly ws: string;

  costGroup = $state<CostGroupBy>("purpose");
  /** Job outcomes seen on the live stream, by job id (the trigger panel matches its 202 job ids against these). */
  jobs = $state<Record<string, JobNote>>({});
  lastCrawl = $state<CrawlNote | null>(null);

  readonly apiHealth;
  readonly health;
  readonly reliability;
  readonly schedule;
  readonly cms;
  readonly runs;
  readonly cooldowns;
  readonly costs;
  readonly runCosts;
  readonly steps;
  readonly publications;
  readonly deliveries;
  readonly documents;

  constructor(ws: string) {
    this.ws = ws;
    this.apiHealth = resource((signal) => getApiHealth(signal));
    this.health = resource((signal) => getHealth(ws, signal));
    this.reliability = resource((signal) => getReliability(ws, signal));
    this.schedule = resource((signal) => getSchedule(ws, signal));
    this.cms = resource((signal) => getCmsHealth(ws, signal));
    this.runs = resource((signal) => listRuns(ws, { limit: 100 }, signal));
    this.cooldowns = resource((signal) => getCooldowns(ws, signal));
    this.costs = resource((signal) => getCosts(ws, { groupBy: this.costGroup }, signal));
    this.runCosts = resource((signal) => getCosts(ws, { groupBy: "run" }, signal));
    this.steps = resource(async (signal) => {
      const id = this.selectedRunId;
      if (!id || !this.runs.data) return null;
      // Deep links can point beyond the first 100 runs. Establish website ownership before requesting a step log.
      const run = this.runList.find((r) => r.id === id) ?? await findWorkspaceRun(ws, id, signal);
      return { id, run, log: run ? await getRunSteps(run.id, signal) : null };
    });
    this.publications = resource((signal) => this.#loadPublications(this.publicationRuns, signal));
    this.deliveries = resource((signal) => listWebhookDeliveries({ workspaceId: ws, limit: 50 }, signal));
    this.documents = resource((signal) => listReceiverDocuments({ workspaceId: ws }, signal));
  }

  /** Newest first (the API orders by createdAt desc). */
  get runList(): RunListItem[] {
    return this.runs.data?.items ?? [];
  }

  /** Runs holding a page's run lock. */
  locks = $derived(activeLocks(this.runList));

  /** Runs whose publications the inspector reads. */
  publicationRuns = $derived(this.runList.filter((r) => PUBLISHABLE_STATES.has(r.state)).slice(0, MAX_PUBLICATION_RUNS));

  /**
   * The run on the timeline: `?run=` when chosen, else the run that is executing right now, else the newest run.
   * Following the live run means a refresh started from this console shows up on the timeline by itself.
   */
  autoRunId = $derived.by(() => {
    const executing = this.locks.find((r) => r.state !== "awaiting_approval");
    return executing?.id ?? this.runList[0]?.id ?? null;
  });
  selectedRunId = $derived<string | null>(router.query.run ?? this.autoRunId);

  selectRun = (id: string | null): void => {
    router.setQuery({ run: id, section: "timeline" });
  };

  async #loadPublications(runs: RunListItem[], signal: AbortSignal): Promise<{ run: RunListItem; publication: Publication }[]> {
    const results = await Promise.all(runs.map((run) => getRunPublications(run.id, signal).then((r) => ({ run, items: r.items }))));
    return results
      .flatMap(({ run, items }) => items.map((publication) => ({ run, publication })))
      .sort((a, b) => (b.publication.createdAt ?? "").localeCompare(a.publication.createdAt ?? ""));
  }

  /** Untracked reads every panel needs once on mount (the tracked ones load from their own effects). */
  loadStatic = (): void => {
    for (const r of [this.apiHealth, this.health, this.reliability, this.schedule, this.cms, this.runs, this.cooldowns, this.runCosts, this.deliveries, this.documents]) {
      void r.load();
    }
  };

  reloadAll = (): void => {
    this.loadStatic();
    void this.costs.load();
    void this.steps.load();
    void this.publications.load();
  };

  /** Route one live event to the reads it can have changed; `undefined` (after a reconnect) refetches everything. */
  onEvent = (e: LiveEventEnvelope | undefined): void => {
    if (!e) {
      this.reloadAll();
      return;
    }
    const load = (...rs: Resource<unknown>[]) => {
      for (const r of rs) void r.load();
    };
    switch (e.type) {
      case "job":
        this.jobs = { ...this.jobs, [e.jobId]: { queue: e.queue, status: e.status, error: e.error, at: e.at } };
        load(this.apiHealth, this.reliability);
        if (e.status === "failed") load(this.health);
        break;
      case "crawl":
        this.lastCrawl = { status: e.status, pages: e.pages, error: e.error, at: e.at };
        load(this.health, this.apiHealth, this.reliability);
        break;
      case "run.created":
        load(this.runs, this.reliability, this.schedule);
        break;
      case "run.state":
        load(this.runs, this.health, this.reliability, this.cooldowns, this.costs, this.runCosts);
        if (e.runId === this.selectedRunId) load(this.steps);
        break;
      case "run.step":
        if (e.runId === this.selectedRunId) load(this.steps);
        load(this.reliability);
        // A finished attempt has written its cost to the ledger.
        if (e.status !== "running") load(this.costs, this.runCosts, this.runs);
        break;
      case "publication":
      case "rollback":
        load(this.runs, this.publications, this.deliveries, this.documents, this.cooldowns, this.cms);
        break;
      case "health":
        load(this.health);
        break;
    }
  };
}
