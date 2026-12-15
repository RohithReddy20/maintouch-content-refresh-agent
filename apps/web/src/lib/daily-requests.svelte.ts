import { getCallLimit } from "./api";
import { resource } from "./resource.svelte";

/** A preview only. Enqueue and each provider attempt still check the current site limit on the server. */
export function dailyRequests(site: () => string, visible: () => boolean) {
  const status = resource(signal => getCallLimit(site(), AbortSignal.any([signal, AbortSignal.timeout(8000)])));

  $effect(() => {
    if (!visible()) return;
    void status.load();
    const refresh = () => { if (!document.hidden) void status.load(); };
    let timer: ReturnType<typeof setTimeout>;
    function nextDay() {
      const now = new Date();
      const midnight = new Date(now).setUTCHours(24, 0, 1, 0);
      timer = setTimeout(() => { refresh(); nextDay(); }, midnight - now.getTime());
    }
    nextDay();
    window.addEventListener("focus", refresh);
    return () => {
      status.abort();
      clearTimeout(timer);
      window.removeEventListener("focus", refresh);
    };
  });

  // The regular resource retains the last good response during a failure. A previous
  // allowance is unsafe to show as current, especially if the last request spent it.
  const current = $derived(status.error || status.loading ? undefined : status.data);
  const remaining = $derived(current?.limit == null ? null : Math.max(0, current.limit - current.used));
  return {
    get current() { return current; },
    get error() { return status.error; },
    get remaining() { return remaining; },
    reload: status.load,
    // A failed preview leaves the server in charge. It never implies unlimited access.
    blocked: (minimum = 1) => status.pending || status.loading || (remaining !== null && remaining < minimum),
  };
}
