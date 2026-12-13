/**
 * Hash router: `#/<view>[/<id>][?ws=<uuid>&k=v]`. The workspace id rides along in the query so deep links (and the
 * E2E clone workspace) survive reloads; `go()` keeps it unless told otherwise.
 */
export const VIEWS = ["inbox", "brand", "runs", "aeo", "evals"] as const;
export type ViewName = (typeof VIEWS)[number];

/** Nav order follows the job: act, then the reasons, the agent's knowledge, the machine, the proof (DESIGN_PLAN.md §1). */
export const NAV_ORDER: readonly ViewName[] = ["inbox", "aeo", "brand", "runs", "evals"];

export const VIEW_SHORT: Record<ViewName, string> = { inbox: "Inbox", aeo: "AEO", brand: "Brand", runs: "Runs", evals: "Evals" };

export const VIEW_LABELS: Record<ViewName, string> = {
  inbox: "Inbox",
  brand: "Brand & rules",
  runs: "Runs & reliability",
  aeo: "AEO & priorities",
  evals: "Evals",
};

export interface ParsedRoute {
  view: ViewName;
  id: string | null;
  query: Record<string, string>;
}

export function parseHash(hash: string): ParsedRoute {
  const raw = hash.replace(/^#\/?/, "");
  const [pathPart = "", queryPart = ""] = raw.split("?", 2);
  const segments = pathPart.split("/").filter(Boolean).map((s) => {
    try { return decodeURIComponent(s); } catch { return ""; }
  });
  const view = (VIEWS as readonly string[]).includes(segments[0] ?? "") ? (segments[0] as ViewName) : "inbox";
  const id = segments[1] || null;
  const query: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(queryPart)) query[k] = v;
  return { view, id, query };
}

export function buildHash(view: ViewName, id?: string | null, query: Record<string, string | null | undefined> = {}): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== null && v !== undefined && v !== "") params.set(k, v);
  const q = params.toString();
  return `#/${view}${id ? `/${encodeURIComponent(id)}` : ""}${q ? `?${q}` : ""}`;
}

class Router {
  view = $state<ViewName>("inbox");
  id = $state<string | null>(null);
  query = $state<Record<string, string>>({});
  #previousHash: string | null = null;

  constructor() {
    if (typeof window === "undefined") return;
    this.#sync();
    window.addEventListener("hashchange", () => this.#sync());
    window.addEventListener("popstate", () => this.#sync());
  }

  #sync(): void {
    const hash = window.location.hash;
    if (this.#previousHash === hash) return;
    this.#previousHash = hash;
    const r = parseHash(hash);
    this.view = r.view;
    this.id = r.id;
    this.query = r.query;
  }

  /** Link target for `<a href>`; keeps the current `ws` unless `query.ws` is given. */
  href = (view: ViewName, id?: string | null, query: Record<string, string | null | undefined> = {}): string =>
    buildHash(view, id, { ws: this.query.ws, ...query });

  go = (view: ViewName, id?: string | null, query: Record<string, string | null | undefined> = {}): void => {
    const next = this.href(view, id, query);
    // Keep the route and the selected control in sync during rapid keyboard navigation.
    if (window.location.hash !== next) history.pushState(null, "", next);
    this.#sync();
  };

  /** Merge into the current query (null removes a key). Uses replaceState: filters shouldn't spam history. */
  setQuery = (patch: Record<string, string | null | undefined>): void => {
    const next = buildHash(this.view, this.id, { ...this.query, ...patch });
    history.replaceState(null, "", next);
    this.#sync();
  };
}

export const router = new Router();
