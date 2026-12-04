/**
 * Current workspace: from `?ws=` in the hash, else the first workspace the API lists (the seeded maintouch.com).
 * Views read `workspace.id` inside their resource fetchers so a workspace switch refetches everything.
 */
import { getWorkspace, listWorkspaces, type WorkspaceDetail, type WorkspaceSummary } from "./api";
import { router } from "./router.svelte";

class WorkspaceState {
  list = $state<WorkspaceSummary[]>([]);
  current = $state<WorkspaceDetail | null>(null);
  error = $state<unknown>(null);
  loading = $state(false);
  #listLoaded = false;

  /** The selected workspace id once known (the ws query param wins). */
  id = $derived<string | null>(router.query.ws ?? this.list[0]?.id ?? null);

  /** Load the workspace list (once) and the selected workspace's detail. */
  load = async (): Promise<void> => {
    this.loading = true;
    try {
      if (!this.#listLoaded) {
        this.list = (await listWorkspaces()).items;
        this.#listLoaded = true;
      }
      const id = this.id;
      if (!id) {
        this.current = null;
        this.error = null;
        return;
      }
      this.current = await getWorkspace(id);
      this.error = null;
      // A workspace created after the list was loaded (e.g. an E2E clone): refresh the list so the switcher shows it.
      if (!this.list.some((w) => w.id === id)) this.list = (await listWorkspaces()).items;
    } catch (err) {
      this.error = err;
    } finally {
      this.loading = false;
    }
  };

  /** Re-read the list and the current detail (after settings changes, rule accepts, new runs). */
  reload = async (): Promise<void> => {
    this.#listLoaded = false;
    await this.load();
  };

  select = (id: string): void => {
    router.go(router.view, null, { ws: id });
  };
}

export const workspace = new WorkspaceState();
