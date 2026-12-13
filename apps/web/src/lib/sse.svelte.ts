/**
 * Live updates: one EventSource per selected workspace on `GET /api/workspaces/:ws/events`.
 *
 * Events carry ids and states only; views refetch over REST. The API does not persist events (no Last-Event-ID
 * replay), so after any reconnect every subscriber is called once with `undefined` to resync from REST.
 * EventSource retries on its own (`retry: 3000` from the server); on top of that a hard failure (CLOSED) is retried
 * with backoff. `state` drives the connection indicator in the top bar.
 */
import { apiUrl, LIVE_EVENT_TYPES, type LiveEventEnvelope, type LiveEventType } from "./api";

export type LiveState = "idle" | "connecting" | "live" | "reconnecting" | "offline";

type Listener = { types: ReadonlySet<LiveEventType> | "*"; fn: (event: LiveEventEnvelope | undefined) => void };

class LiveEvents {
  state = $state<LiveState>("idle");
  workspaceId = $state<string | null>(null);
  lastEventAt = $state<string | null>(null);
  eventCount = $state(0);
  #source: EventSource | null = null;
  #listeners = new Set<Listener>();
  #everConnected = false;
  #retryMs = 1000;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;

  /** Point the stream at a workspace (no-op when unchanged). */
  connect = (workspaceId: string | null): void => {
    if (workspaceId === this.workspaceId && (this.#source || this.#retryTimer || !workspaceId)) return;
    this.disconnect();
    this.workspaceId = workspaceId;
    this.lastEventAt = null;
    this.eventCount = 0;
    this.#retryMs = 1000;
    this.#everConnected = false;
    if (!workspaceId || typeof EventSource === "undefined") return;
    this.#open();
  };

  disconnect = (): void => {
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    this.#source?.close();
    this.#source = null;
    this.state = "idle";
  };

  /**
   * Call `fn` for matching events, and with `undefined` after a reconnect (refetch everything you show).
   * Returns the unsubscribe function, so it can be returned straight from `$effect`.
   */
  subscribe = (types: readonly LiveEventType[] | "*", fn: (event: LiveEventEnvelope | undefined) => void): (() => void) => {
    const listener: Listener = { types: types === "*" ? "*" : new Set(types), fn };
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  #open(): void {
    const ws = this.workspaceId;
    if (!ws) return;
    this.state = this.#everConnected ? "reconnecting" : "connecting";
    const source = new EventSource(apiUrl(`/workspaces/${ws}/events`));
    this.#source = source;

    source.onopen = () => {
      if (this.#source !== source) return;
      const wasReconnect = this.#everConnected;
      this.#everConnected = true;
      this.#retryMs = 1000;
      this.state = "live";
      if (wasReconnect) this.#emit(undefined);
    };

    source.onerror = () => {
      if (this.#source !== source) return;
      if (source.readyState === EventSource.CLOSED) {
        // The browser gave up (e.g. HTTP error): retry ourselves with backoff.
        this.state = "offline";
        source.close();
        this.#source = null;
        const delay = this.#retryMs;
        this.#retryMs = Math.min(this.#retryMs * 2, 30_000);
        this.#retryTimer = setTimeout(() => {
          this.#retryTimer = null;
          if (this.workspaceId === ws) this.#open();
        }, delay);
      } else {
        // CONNECTING: the browser is retrying on its own.
        this.state = this.#everConnected ? "reconnecting" : "connecting";
      }
    };

    const onMessage = (msg: MessageEvent<string>) => {
      if (this.#source !== source) return;
      let event: LiveEventEnvelope;
      try {
        event = JSON.parse(msg.data) as LiveEventEnvelope;
      } catch {
        return;
      }
      if (event.workspaceId !== ws) return;
      this.lastEventAt = event.at ?? new Date().toISOString();
      this.eventCount++;
      this.#emit(event);
    };
    for (const type of LIVE_EVENT_TYPES) source.addEventListener(type, onMessage as EventListener);
  }

  #emit(event: LiveEventEnvelope | undefined): void {
    for (const l of [...this.#listeners]) {
      if (event && l.types !== "*" && !l.types.has(event.type)) continue;
      try {
        l.fn(event);
      } catch (err) {
        console.warn("[live] listener failed", err);
      }
    }
  }
}

export const live = new LiveEvents();
