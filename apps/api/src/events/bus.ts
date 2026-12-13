/**
 * Cross-process event bus on Postgres LISTEN/NOTIFY.
 *
 * Producers call `emitEvent(db, event)` with the SAME executor they use for the state change, so when called inside
 * a transaction the notification is delivered only if (and when) that transaction commits — subscribers never see an
 * event for a state change that rolled back. Payloads are tiny (ids + states); consumers fetch details over REST.
 *
 * Consumers (the SSE route) use one shared `EventSubscriber` per process: a dedicated pg client LISTENing on
 * `maintouch_events`, reconnecting with backoff, fanning out to in-process listeners filtered by workspace.
 */
import { sql } from "drizzle-orm";
import pg from "pg";
import type { RunState } from "@maintouch/shared";
import { DEFAULT_DATABASE_URL } from "../db/client.js";
import type { DbExecutor } from "../refresh/state-machine.js";

export const EVENT_CHANNEL = "maintouch_events";

export type MaintouchEvent =
  | { type: "website.activity"; workspaceId: string; archived: boolean; version: number }
  | { type: "run.created"; workspaceId: string; runId: string; pageId: string; trigger: string }
  | { type: "run.state"; workspaceId: string; runId: string; from: RunState; to: RunState; error?: string | null }
  | {
      type: "run.step";
      workspaceId: string;
      runId: string;
      step: RunState;
      status: "running" | "succeeded" | "failed";
      attempt: number;
      runStepId: string;
    }
  | { type: "hunk.reviewed"; workspaceId: string; runId: string; hunkId: string; status: string }
  | { type: "publication"; workspaceId: string; runId: string; publicationId: string; status: string; adapterType: string }
  | { type: "rollback"; workspaceId: string; runId: string; publicationId: string; status: string; adapterType: string }
  | { type: "rule.proposed"; workspaceId: string; ruleId: string; reasonCode: string; hunkId?: string | null }
  | { type: "offer.reviewed"; workspaceId: string; pageId: string }
  | { type: "brand.changed"; workspaceId: string; brandProfileId: string }
  | { type: "rule.decided"; workspaceId: string; ruleId: string; status: "accepted" | "dismissed"; brandProfileId?: string | null }
  | { type: "crawl"; workspaceId: string; status: "started" | "finished" | "failed"; pages?: number; error?: string }
  | { type: "job"; workspaceId: string; queue: string; jobId: string; status: "queued" | "failed" | "completed"; error?: string }
  | { type: "health"; workspaceId: string; alertIds: string[] };

export type MaintouchEventType = MaintouchEvent["type"];

/** Envelope as delivered to subscribers. */
export type EventEnvelope = MaintouchEvent & { id: string; at: string };

let seq = 0;

/** pg_notify the event (transaction-aware: delivered on commit of `db` when it is a transaction). Never throws. */
export async function emitEvent(db: DbExecutor, event: MaintouchEvent): Promise<void> {
  const envelope: EventEnvelope = { ...event, id: `${Date.now().toString(36)}-${process.pid}-${(seq++).toString(36)}`, at: new Date().toISOString() };
  let payload = JSON.stringify(envelope);
  if (Buffer.byteLength(payload) > 7900) {
    // NOTIFY payloads are capped at 8000 bytes; trim free-text fields.
    payload = JSON.stringify({ ...envelope, error: "error" in envelope && envelope.error ? String(envelope.error).slice(0, 500) : undefined });
  }
  try {
    await db.execute(sql`select pg_notify(${EVENT_CHANNEL}, ${payload})`);
  } catch (err) {
    // Events are best-effort telemetry; never fail a state change because of them.
    console.warn(`[events] pg_notify failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export type EventListener = (event: EventEnvelope) => void;

/** One LISTEN connection per process, fanned out to filtered listeners. */
export class EventSubscriber {
  private client: pg.Client | null = null;
  private listeners = new Set<{ workspaceId: string | null; fn: EventListener }>();
  private connecting: Promise<void> | null = null;
  private closed = false;
  private retryMs = 500;

  constructor(private readonly connectionString = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL) {}

  /** Subscribe to one workspace's events (or all with null). Returns an unsubscribe function. */
  async subscribe(workspaceId: string | null, fn: EventListener): Promise<() => void> {
    const entry = { workspaceId, fn };
    this.listeners.add(entry);
    await this.ensureConnected();
    return () => {
      this.listeners.delete(entry);
    };
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.listeners.clear();
    const c = this.client;
    this.client = null;
    if (c) await c.end().catch(() => undefined);
  }

  private ensureConnected(): Promise<void> {
    if (this.client || this.closed) return Promise.resolve();
    this.connecting ??= this.connect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async connect(): Promise<void> {
    const client = new pg.Client({ connectionString: this.connectionString });
    client.on("notification", (msg) => {
      if (msg.channel !== EVENT_CHANNEL || !msg.payload) return;
      let event: EventEnvelope;
      try {
        event = JSON.parse(msg.payload) as EventEnvelope;
      } catch {
        return;
      }
      for (const l of this.listeners) {
        if (l.workspaceId === null || l.workspaceId === event.workspaceId) {
          try {
            l.fn(event);
          } catch {
            /* a broken listener must not break the others */
          }
        }
      }
    });
    client.on("error", () => this.handleDisconnect(client));
    client.on("end", () => this.handleDisconnect(client));
    await client.connect();
    await client.query(`LISTEN ${EVENT_CHANNEL}`);
    this.client = client;
    this.retryMs = 500;
  }

  private handleDisconnect(client: pg.Client): void {
    if (this.client !== client) return;
    this.client = null;
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    const delay = this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, 30_000);
    setTimeout(() => {
      if (this.closed || this.listeners.size === 0 || this.client) return;
      this.ensureConnected().catch(() => this.scheduleReconnect());
    }, delay).unref();
  }
}

let shared: EventSubscriber | undefined;

/** Process-wide subscriber (lazy). */
export function getEventSubscriber(): EventSubscriber {
  shared ??= new EventSubscriber();
  return shared;
}

export async function closeEventSubscriber(): Promise<void> {
  if (shared) await shared.close();
  shared = undefined;
}
