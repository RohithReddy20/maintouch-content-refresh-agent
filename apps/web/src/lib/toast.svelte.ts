/**
 * App-wide notifications (rendered by `lib/ui/Toasts.svelte` in the shell). Run-level outcomes only: a per-hunk
 * decision shows on its own card, not here (docs/design/research-skills.md R3).
 * Success and info auto-dismiss after 5s; the timer pauses while the pointer or focus is on the stack and while the tab
 * is hidden. Errors stay until dismissed.
 */
export type ToastTone = "ok" | "warn" | "bad" | "info";

export interface ToastInput {
  tone: ToastTone;
  title: string;
  body?: string;
  link?: { href: string; label: string };
  /** Auto-dismiss after ms (default 5000; 0 = sticky). Errors default to sticky. */
  timeoutMs?: number;
}

export interface ToastItem extends ToastInput {
  id: number;
}

interface Timer {
  remaining: number;
  startedAt: number;
  handle: ReturnType<typeof setTimeout> | null;
}

class ToastState {
  items = $state<ToastItem[]>([]);
  #seq = 0;
  #timers = new Map<number, Timer>();
  #paused = false;

  push = (input: ToastInput): number => {
    const id = ++this.#seq;
    this.items = [...this.items, { ...input, id }];
    const timeout = input.timeoutMs ?? (input.tone === "bad" ? 0 : 5000);
    if (timeout > 0) {
      const timer: Timer = { remaining: timeout, startedAt: Date.now(), handle: null };
      this.#timers.set(id, timer);
      if (!this.#paused) this.#start(id, timer);
    }
    return id;
  };

  dismiss = (id: number): void => {
    const t = this.#timers.get(id);
    if (t?.handle) clearTimeout(t.handle);
    this.#timers.delete(id);
    this.items = this.items.filter((x) => x.id !== id);
  };

  /** Hover, focus or a hidden tab: hold every timer where it is. */
  pause = (): void => {
    if (this.#paused) return;
    this.#paused = true;
    for (const t of this.#timers.values()) {
      if (t.handle) {
        clearTimeout(t.handle);
        t.handle = null;
        t.remaining = Math.max(0, t.remaining - (Date.now() - t.startedAt));
      }
    }
  };

  resume = (): void => {
    if (!this.#paused) return;
    this.#paused = false;
    for (const [id, t] of this.#timers) this.#start(id, t);
  };

  #start(id: number, t: Timer): void {
    t.startedAt = Date.now();
    t.handle = setTimeout(() => this.dismiss(id), t.remaining);
  }
}

export const toast = new ToastState();
