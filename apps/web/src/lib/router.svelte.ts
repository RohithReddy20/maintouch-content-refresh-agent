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

type Form = "review" | "settings";
export function leavesForm(form: Form, current: ParsedRoute, next: ParsedRoute): boolean {
  if (current.query.ws !== next.query.ws || next.query.setup === "new") return true;
  if (form === "settings") return next.query.settings !== "website" && next.query.settings !== "publishing"
    && !(next.view === "brand" && next.query.section === "settings");
  return next.view !== "inbox" || next.id !== current.id || next.query.setup === "progress";
}

function warnOnUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true;
}

class Router {
  view = $state<ViewName>("inbox");
  id = $state<string | null>(null);
  query = $state<Record<string, string>>({});
  #previousHash: string | null = null;
  #position = 0;
  #restoring = false;
  #forms = new Set<{ kind: Form }>();

  constructor() {
    if (typeof window === "undefined") return;
    this.#position = history.state?.routePosition ?? 0;
    history.replaceState({ ...history.state, routePosition: this.#position }, "");
    this.#sync();
    window.addEventListener("hashchange", () => this.#traverse());
    window.addEventListener("popstate", () => this.#traverse());
    // Check a normal in-app link *before* the browser follows it. Cancelling
    // must not add a history entry or erase the existing Forward destination.
    document.addEventListener("click", event => {
      if (!this.#forms.size || event.defaultPrevented || event.button !== 0 ||
          event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const link = event.target instanceof Element ? event.target.closest("a") : null;
      const href = link?.getAttribute("href");
      if (!link || !href?.startsWith("#/") || link.hasAttribute("download") ||
          (link.target && link.target !== "_self")) return;
      event.preventDefault();
      this.#push(href);
    });
  }

  /** One token per changed form, even when several passages are open. Never retain their contents. */
  protect(kind: Form) {
    const token = { kind };
    this.#forms.add(token);
    window.addEventListener("beforeunload", warnOnUnload);
    return () => {
      this.#forms.delete(token);
      if (!this.#forms.size) window.removeEventListener("beforeunload", warnOnUnload);
    };
  }

  #allow(hash: string) {
    if (!this.#forms.size || this.#previousHash === hash) return true;
    const from = parseHash(this.#previousHash ?? "");
    const next = parseHash(hash);
    const lost = new Set([...this.#forms].map(f => f.kind).filter(kind => leavesForm(kind, from, next)));
    if (!lost.size) return true;
    const what = lost.size > 1 ? "review changes and website settings" : lost.has("settings") ? "website settings" : "review changes";
    return window.confirm(`Discard unsaved ${what} and leave this screen?`);
  }

  // Back and Forward change the URL before popstate. Undo a cancelled traversal without
  // replacing the destination or asking again when hashchange follows popstate.
  #traverse() {
    const hash = window.location.hash;
    if (this.#restoring) {
      if (hash === this.#previousHash) this.#restoring = false;
      return;
    }
    const known = history.state?.routePosition;
    const position = known ?? this.#position + 1;
    // Firefox can dispatch hashchange during the popstate confirmation's
    // nested event loop. Mark it pending *before* opening the dialog.
    this.#restoring = true;
    if (!this.#allow(hash)) {
      // A manually entered fragment need not carry a position. There is no
      // known traversal to reverse in that case, and history.go(0) reloads.
      if (known == null || position === this.#position) {
        history.replaceState({ ...history.state, routePosition: this.#position }, "", this.#previousHash || "#/inbox");
        this.#restoring = false;
        return;
      }
      history.go(this.#position - position);
      return;
    }
    this.#restoring = false;
    this.#position = position;
    if (history.state?.routePosition == null) history.replaceState({ ...history.state, routePosition: position }, "");
    this.#sync();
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

  #push(next: string) {
    // Keep the route and the selected control in sync during rapid keyboard navigation.
    if (!this.#allow(next)) return;
    if (window.location.hash !== next) history.pushState({ routePosition: ++this.#position }, "", next);
    this.#sync();
  }

  go = (view: ViewName, id?: string | null, query: Record<string, string | null | undefined> = {}): void => {
    this.#push(this.href(view, id, query));
  };

  replace = (next: string): boolean => {
    if (!this.#allow(next)) return false;
    history.replaceState({ ...history.state, routePosition: this.#position }, "", next);
    this.#sync();
    return true;
  };

  /** Merge into the current query (null removes a key). Uses replaceState: filters shouldn't spam history. */
  setQuery = (patch: Record<string, string | null | undefined>): void => {
    const next = buildHash(this.view, this.id, { ...this.query, ...patch });
    this.replace(next);
  };
}

export const router = new Router();
