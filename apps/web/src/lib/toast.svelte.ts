/** App-wide notifications (rendered by `lib/ui/Toasts.svelte` in the shell). */
export type ToastTone = "ok" | "warn" | "bad" | "info";

export interface ToastInput {
  tone: ToastTone;
  title: string;
  body?: string;
  link?: { href: string; label: string };
  /** Auto-dismiss after ms (default 6000; 0 = sticky). Errors default to sticky. */
  timeoutMs?: number;
}

export interface ToastItem extends ToastInput {
  id: number;
}

class ToastState {
  items = $state<ToastItem[]>([]);
  #seq = 0;

  push = (input: ToastInput): number => {
    const id = ++this.#seq;
    this.items = [...this.items, { ...input, id }];
    const timeout = input.timeoutMs ?? (input.tone === "bad" ? 0 : 6000);
    if (timeout > 0) setTimeout(() => this.dismiss(id), timeout);
    return id;
  };

  dismiss = (id: number): void => {
    this.items = this.items.filter((t) => t.id !== id);
  };
}

export const toast = new ToastState();
