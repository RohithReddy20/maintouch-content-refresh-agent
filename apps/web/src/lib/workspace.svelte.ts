import { ApiError, getWorkspace, listWorkspaces, type WorkspaceDetail, type WorkspaceSummary } from "./api";
import { router } from "./router.svelte";

const LAST_SITE_KEY = "content-refresh.last-website";

class WorkspaceState {
  list = $state<WorkspaceSummary[]>([]);
  #detail = $state<WorkspaceDetail | null>(null);
  error = $state<unknown>(null);
  loading = $state(true);
  #listLoaded = false;
  #controller: AbortController | null = null;

  #remembered = $state<string | null>(null);

  constructor() {
    try {
      this.#remembered = window.localStorage.getItem(LAST_SITE_KEY);
    } catch {
      // Private browsing and non-browser renderers can disable storage.
    }
  }

  id = $derived<string | null>(router.query.ws ?? this.list.find((site) => !site.archivedAt && site.id === this.#remembered)?.id ?? this.list.find(s => !s.archivedAt)?.id ?? this.list[0]?.id ?? null);
  current = $derived(this.#detail?.id === this.id ? this.#detail : null);

  load = async (): Promise<void> => {
    this.#controller?.abort();
    const controller = new AbortController();
    this.#controller = controller;
    this.loading = true;
    this.error = null;
    try {
      // A deep link or newly created website can point outside the cached list.
      if (!this.#listLoaded || (this.id && !this.list.some((site) => site.id === this.id))) {
        const { items } = await listWorkspaces(controller.signal);
        if (controller.signal.aborted) return;
        this.list = items;
        this.#listLoaded = true;
      }
      const id = this.id;
      if (id && !this.list.some((site) => site.id === id)) {
        throw new ApiError(404, "workspace_not_found", "This website is no longer in your workspace list.");
      }
      const detail = id ? await getWorkspace(id, controller.signal) : null;
      if (controller.signal.aborted) return;
      this.#detail = detail;
      if (detail && this.#remembered !== detail.id) {
        this.#remembered = detail.id;
        try {
          window.localStorage.setItem(LAST_SITE_KEY, detail.id);
        } catch {
          // The selection still persists in this tab and in explicit workspace URLs.
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) this.error = err;
    } finally {
      if (!controller.signal.aborted) this.loading = false;
    }
  };

  reload = async (): Promise<void> => {
    this.#listLoaded = false;
    await this.load();
  };

  select = (id: string): void => {
    router.go(router.view, null, { ws: id });
  };
}

export const workspace = new WorkspaceState();
