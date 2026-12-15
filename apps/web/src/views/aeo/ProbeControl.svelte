<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { ApiError, getProbeJob, saveProbeQuestions, startProbeJob, type AeoProbeJob } from "$lib/api";
  import { router } from "$lib/router.svelte";
  import { live } from "$lib/sse.svelte";
  import { plural } from "$lib/format";
  import Button from "$lib/ui/Button.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import Loading from "$lib/ui/Loading.svelte";
  import { dailyRequests } from "$lib/daily-requests.svelte";
  import DailyRequests from "$lib/ui/DailyRequests.svelte";

  let { ws, displayedBatch, onresults }: { ws: string; displayedBatch: string | null; onresults: (batchId: string) => void } = $props();
  const hasBatch = $derived(!!displayedBatch);
  const uid = $props.id();
  const controller = new AbortController();
  let job = $state<AeoProbeJob | null>(null);
  let error = $state<unknown>(null);
  let editing = $state(false);
  let draft = $state("");
  let expected = $state<string[]>([]);
  let saved = $state(false);
  const questions = $derived(job?.nextPlan?.questions ?? []);
  const lines = $derived(draft.split(/\r?\n/).map(line => line.trim()).filter(Boolean));
  let samples = $state<1 | 2 | 3>(1);
  let expanded = $state(untrack(() => !hasBatch));
  let busy = $state(false);
  let timer: ReturnType<typeof setTimeout>;
  let disposed = false;
  let version = 0;
  let pendingSubmission = $state.raw<{ intent: string; requestId: string } | null>(null);

  const active = $derived(job?.status === "running" || job?.status === "queued");
  const plan = $derived(job?.nextPlan ?? { promptCount: job?.promptCount ?? 0, engineCount: job?.engineCount ?? 0, generatePrompts: true });
  const planned = $derived(plan.promptCount * plan.engineCount * samples);
  const remaining = $derived(job ? Math.max(0, job.total - job.ok) : 0);
  const canRetry = $derived(!!job?.batchId && (job.status === "partial" || job.status === "failed") && remaining > 0);
  const usage = dailyRequests(() => ws, () => expanded && !!job && !active && !busy);
  const minimum = $derived(planned + Number(plan.generatePrompts));

  // A lost response may have spent the last slot already. Permit that exact
  // request ID to retrieve its result even when a new submission would be blocked.
  function submission(retry: boolean) {
    const body = retry && job?.batchId ? { retryBatchId: job.batchId } : { runsPerPrompt: samples, questionIds: job?.nextPlan?.questions?.map(q => q.id) };
    const intent = JSON.stringify(body);
    const storageKey = `content-refresh:pending-probe:${ws}:${intent}`;
    let previous = pendingSubmission?.intent === intent ? pendingSubmission.requestId : null;
    try { previous ??= sessionStorage.getItem(storageKey); } catch { /* Storage is optional. */ }
    return { body, intent, storageKey, previous };
  }
  const fresh = $derived(submission(false));
  const retrying = $derived(submission(true));
  const blockNew = $derived(planned === 0 || editing || (!fresh.previous && usage.blocked(minimum)));
  const blockRetry = $derived(!canRetry || editing || (!retrying.previous && usage.blocked()));

  function update(next: AeoProbeJob) {
    if (disposed) return;
    const wasActive = active;
    job = next;
    error = null;
    if (next.status === "running" || next.status === "queued") {
      expanded = true;
      timer = setTimeout(check, 2500);
    } else if (wasActive && next.batchId && next.ok > 0) {
      onresults(next.batchId);
    }
  }

  async function check() {
    if (busy || disposed) return;
    clearTimeout(timer);
    const request = ++version;
    try {
      const result = await getProbeJob(ws, controller.signal);
      if (request === version) update(result);
    } catch (err) {
      if (!disposed && request === version) error = err;
    }
  }

  function newRequestId() {
    if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
    // Local HTTP previews on another device do not expose randomUUID.
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
  }

  function editQuestions() {
    expected = questions.map(q => q.id);
    draft = questions.map(q => q.text).join("\n");
    editing = true;
    saved = false;
  }

  async function save() {
    if (busy || active) return;
    ++version;
    busy = true;
    try {
      update(await saveProbeQuestions(ws, lines, expected));
      editing = false;
      saved = true;
    } catch (err) {
      if (!disposed) error = err;
    } finally {
      if (!disposed) busy = false;
    }
  }

  async function start(retry: boolean) {
    if (busy || active || !job || (retry ? blockRetry : blockNew)) return;
    ++version;
    clearTimeout(timer);
    busy = true;
    error = null;
    const { body, intent, storageKey, previous } = retry ? retrying : fresh;
    saved = false;
    // Keep the key through a lost response or reload so repeating the same submission cannot queue it twice.
    const requestId = previous ?? newRequestId();
    pendingSubmission = { intent, requestId };
    try { sessionStorage.setItem(storageKey, requestId); } catch { /* In-memory retry still works. */ }
    const clearSubmission = () => {
      pendingSubmission = null;
      try { sessionStorage.removeItem(storageKey); } catch { /* Storage is optional. */ }
    };
    let checkActive = false;
    try {
      update(await startProbeJob(ws, { ...body, requestId }));
      clearSubmission();
    } catch (err) {
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) clearSubmission();
      checkActive = err instanceof ApiError && err.code === "probe_in_progress";
      if (!disposed) error = err;
    } finally {
      if (!disposed) busy = false;
      if (checkActive) void check();
    }
  }

  onMount(() => {
    const unsubscribe = live.subscribe(["job"], (event) => {
      if (!event || (event.type === "job" && event.queue === "aeo-probe")) void check();
    });
    void check();
    return () => {
      unsubscribe();
      disposed = true;
      clearTimeout(timer);
      controller.abort();
    };
  });
</script>

<details class="probe" bind:open={expanded} data-testid="aeo-probe-control">
  <summary>
    <strong>{hasBatch ? "Run another visibility check" : "Measure this website in AI answers"}</strong>
    {#if active}<span class="pill">{job?.status === "queued" ? "Queued" : "Running"}</span>{/if}
  </summary>
  <div class="body">
    {#if !job && !error}
      <Loading label="Checking probe settings" lines={1} />
    {:else if job}
      {#if job.status !== "idle"}
        <div class="result" role="status" data-testid="aeo-probe-status">
          <span class="pixel" class:done={job.status === "completed"} class:bad={job.status === "failed"} class:partial={job.status === "partial"} aria-hidden="true"></span>
          <div>
            <strong>{job.status === "queued" ? "Probe queued" : job.status === "running" ? "Probe in progress" : job.status === "partial" ? "Some answers are missing" : job.status === "failed" ? "Probe failed" : "Probe complete"}</strong>
            <p>{plural(job.ok, "answer")} received of {job.total} planned{job.errors ? ` · ${plural(job.errors, "error")}` : ""}.</p>
            {#if job.error}<p class="message">{job.error}</p>{/if}
            {#if job.ok > 0 && job.batchId && job.batchId !== displayedBatch}
              <a href={router.href("aeo", null, { batch: job.batchId })}>View these answers</a>
            {/if}
          </div>
        </div>
      {/if}
      {#if !active}
        {#if plan.engineCount === 0}<p class="message">Configure an answer engine on the worker to run a visibility check.</p>{/if}
        <div class="questions">
          <strong>Questions for the next check</strong>
          {#if editing}
            <label for="{uid}-questions">Enter one to five questions, one per line. Leave out your brand name and private details.</label>
            <textarea id="{uid}-questions" rows="5" maxlength="2505" bind:value={draft} disabled={busy} placeholder="How do I compare the options for my team?"></textarea>
            <p class="cost">{lines.length} of 5 · 3 to 500 characters each. Saving uses no model calls. Earlier answers stay with their original questions.</p>
            <div class="actions">
              <Button {busy} variant="primary" disabled={!lines.length || lines.length > 5 || lines.some(q => q.length < 3 || q.length > 500)} onclick={save}>Save questions</Button>
              <Button disabled={busy} onclick={() => { editing = false; error = null; }}>Cancel</Button>
            </div>
          {:else}
            {#if saved}<p role="status">Questions saved. No check started.</p>{/if}
            {#if questions.length}
              <ol>{#each questions as q (q.id)}<li>{q.text}</li>{/each}</ol>
            {:else if plan.generatePrompts}
              <p>Use your own questions or generate five from your website when you run the check.</p>
            {/if}
            <Button disabled={busy} onclick={editQuestions}>{questions.length ? "Edit questions" : "Use my questions"}</Button>
          {/if}
        </div>
        <div class="settings">
          <label for="{uid}-samples">Samples per question per engine</label>
          <select id="{uid}-samples" bind:value={samples} disabled={busy}>
            {#each [1, 2, 3] as n}<option value={n}>{n}</option>{/each}
          </select>
        </div>
        <p class="cost"><strong>{plural(planned, "answer request")}</strong> for {plural(plan.promptCount, "audience question")} across
          {plural(plan.engineCount, "engine")}. {plan.generatePrompts ? `Generating questions takes another request. Plan for at least ${minimum} in total. ` : ""}CLI runs use the CLI’s configured account. API credentials can incur charges.</p>
        <p class="cost">This checks mentions without browsing. {samples === 1 ? "Single samples are exploratory and stay out of automatic ranking." : "Ranking requires consistent models and repeated answers."}
          {#if canRetry}Retrying uses the original questions and sample count.{/if}
        </p>
        <DailyRequests {usage} {minimum} retry={canRetry ? remaining : 0} />
        {#if !busy && (fresh.previous || (canRetry && retrying.previous))}
          <p class="cost">The last submission was not confirmed. Retrying the same request checks for an existing job before starting work.</p>
        {/if}
        <div class="actions">
          {#if canRetry}
            <Button busy={busy} disabled={blockRetry} variant="primary" onclick={() => start(true)}>Retry {plural(remaining, "missing answer")}</Button>
          {/if}
          <Button busy={busy} disabled={blockNew} variant={canRetry || hasBatch ? "secondary" : "primary"} onclick={() => start(false)} data-testid="aeo-probe-start">
            {fresh.previous && !busy ? "Retry same request" : hasBatch || canRetry ? "Start a new probe" : "Run visibility check"}
          </Button>
        </div>
      {/if}
    {/if}
    {#if error}<ErrorNotice {error} retry={check} />{/if}
  </div>
</details>

<style>
  .probe { border: 1px solid var(--line-strong); background: var(--surface); border-radius: var(--r-2); }
  summary { padding: var(--s-3) var(--s-4); cursor: pointer; }
  summary strong { margin-left: var(--s-1); }
  .pill { margin-left: var(--s-2); color: var(--text-2); font-size: var(--t-meta); }
  .body { display: grid; gap: var(--s-3); justify-items: start; padding: var(--s-4); border-top: 1px solid var(--line); }
  .result { display: flex; gap: var(--s-2); align-items: baseline; }
  .result p, .cost { color: var(--text-2); }
  .message { color: var(--bad); overflow-wrap: anywhere; }
  .pixel { display: inline-block; width: 9px; height: 9px; flex-shrink: 0; border: 1px solid var(--line-input); }
  .pixel.done { background: var(--ok-fill); border-color: var(--ok-fill); }
  .pixel.bad { background: var(--bad-fill); border-color: var(--bad-fill); }
  .pixel.partial { border: 2px solid var(--review-ring); }
  .questions { display: grid; gap: var(--s-2); width: 100%; min-width: 0; overflow-wrap: anywhere; }
  .questions :global(button) { justify-self: start; min-height: 40px; }
  .questions textarea { min-width: 0; width: 100%; padding: var(--s-3); resize: vertical; font-size: 1rem; }
  .questions ol { margin: 0; padding-left: var(--s-5); }
  .questions li { margin-bottom: var(--s-1); }
  .body { grid-template-columns: minmax(0,1fr); }
  .settings { display: flex; align-items: center; flex-wrap: wrap; gap: var(--s-3); }
  .settings label { font-weight: 500; }
  .cost { max-width: 68ch; font-size: var(--t-meta); line-height: 1.5; }
  .cost strong { color: var(--ink); }
  .actions { display: flex; gap: var(--s-2); flex-wrap: wrap; }
</style>
