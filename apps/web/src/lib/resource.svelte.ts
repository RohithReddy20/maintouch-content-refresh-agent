/**
 * Async data with runes. `load()` aborts the previous request and keeps stale `data` visible while reloading, so
 * live (SSE-triggered) refetches never flash an empty state.
 *
 *   const runs = resource((signal) => listRuns(workspace.id!, { state }, signal));
 *   $effect(() => { runs.load(); });   // re-runs when reactive reads inside the fetcher change
 */
export class Resource<T> {
  data = $state<T | undefined>(undefined);
  error = $state<unknown>(null);
  loading = $state(false);
  loadedAt = $state<number | null>(null);
  #controller: AbortController | null = null;
  #fetcher: (signal: AbortSignal) => Promise<T>;

  constructor(fetcher: (signal: AbortSignal) => Promise<T>) {
    this.#fetcher = fetcher;
  }

  /** True until the first successful load. */
  get pending(): boolean {
    return this.loadedAt === null && this.error === null;
  }

  load = async (): Promise<void> => {
    this.#controller?.abort();
    const controller = new AbortController();
    this.#controller = controller;
    // Called synchronously so an enclosing $effect tracks the fetcher's reactive reads.
    let promise: Promise<T>;
    try {
      promise = this.#fetcher(controller.signal);
    } catch (err) {
      this.error = err;
      return;
    }
    this.loading = true;
    try {
      const data = await promise;
      if (controller.signal.aborted) return;
      this.data = data;
      this.error = null;
      this.loadedAt = Date.now();
    } catch (err) {
      if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) return;
      this.error = err;
    } finally {
      if (this.#controller === controller) this.loading = false;
    }
  };

  /** Replace data locally (optimistic update after a mutation that returned the new value). */
  set(data: T): void {
    this.data = data;
    this.loadedAt = Date.now();
  }

  abort(): void {
    this.#controller?.abort();
  }
}

export function resource<T>(fetcher: (signal: AbortSignal) => Promise<T>): Resource<T> {
  return new Resource(fetcher);
}
