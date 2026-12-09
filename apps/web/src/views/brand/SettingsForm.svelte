<script lang="ts">
  import { untrack } from "svelte";
  import { ApiError, getCmsHealth, getSchedule, updateSettings } from "$lib/api";
  import { dateTime, int, relTime } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import { toast } from "$lib/toast.svelte";
  import Button from "$lib/ui/Button.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import { workspace } from "$lib/workspace.svelte";
  import Section from "./Section.svelte";
  import {
    changedSummary,
    issuesToFieldErrors,
    settingsPatch,
    validateSettings,
    valuesFromWorkspace,
    type FieldErrors,
    type SettingsField,
    type SettingsValues,
  } from "./settings-form";
  import type { WorkspaceDetail } from "$lib/api";

  let { current }: { current: WorkspaceDetail } = $props();

  const workspaceId = $derived(current.id);
  const schedule = resource((signal) => getSchedule(workspaceId, signal));
  const cms = resource((signal) => getCmsHealth(workspaceId, signal));
  $effect(() => {
    schedule.load();
  });
  $effect(() => {
    cms.load();
  });

  let base = $state<SettingsValues>(untrack(() => valuesFromWorkspace(current)));
  let values = $state<SettingsValues>(untrack(() => valuesFromWorkspace(current)));
  let submitted = $state(false);
  let touched = $state<Partial<Record<SettingsField, boolean>>>({});
  let serverErrors = $state<FieldErrors>({});
  let saving = $state(false);
  let saveError = $state<unknown>(null);

  // Keep the form in step with the workspace (other tabs, SSE-driven reloads) unless there are unsaved edits.
  $effect(() => {
    const next = valuesFromWorkspace(current);
    untrack(() => {
      const wasDirty = Object.keys(settingsPatch(values, base)).length > 0;
      base = next;
      if (!wasDirty) values = { ...next };
    });
  });

  const clientErrors = $derived(validateSettings(values));
  const patch = $derived(Object.keys(clientErrors).length ? null : settingsPatch(values, base));
  const dirty = $derived(Object.keys(settingsPatch(values, base)).length > 0);

  function errorFor(field: SettingsField): string | undefined {
    return serverErrors[field] ?? (submitted || touched[field] ? clientErrors[field] : undefined);
  }

  const loopbackUrl = $derived.by(() => {
    const hook = cms.data?.adapters.find((a) => a.adapterType === "webhook");
    const details = hook?.details as Record<string, unknown> | undefined;
    return typeof details?.url === "string" ? details.url : null;
  });

  function touch(field: SettingsField) {
    touched = { ...touched, [field]: true };
  }

  function reset() {
    values = { ...base };
    submitted = false;
    touched = {};
    serverErrors = {};
    saveError = null;
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    submitted = true;
    serverErrors = {};
    saveError = null;
    if (!patch) {
      const firstBad = Object.keys(clientErrors)[0];
      if (firstBad) document.getElementById(`settings-${firstBad}`)?.focus();
      return;
    }
    if (Object.keys(patch).length === 0) return;
    saving = true;
    try {
      const res = await updateSettings(workspaceId, patch);
      const saved = valuesFromWorkspace(res.workspace);
      base = saved;
      values = { ...saved };
      submitted = false;
      touched = {};
      toast.push({
        tone: "ok",
        title: "Settings saved",
        body: [`Changed ${changedSummary(res.changed)}.`, res.schedulesNote].filter(Boolean).join(" "),
      });
      schedule.load();
      await workspace.reload();
    } catch (err) {
      if (err instanceof ApiError && err.status === 400) {
        const mapped = issuesToFieldErrors(err.details);
        serverErrors = Object.keys(mapped).length ? mapped : { _form: err.message };
      } else {
        saveError = err;
      }
    } finally {
      saving = false;
    }
  }
</script>

{#snippet fieldError(field: SettingsField)}
  {@const msg = errorFor(field)}
  {#if msg}<p class="err small" id="settings-{field}-error">{msg}</p>{/if}
{/snippet}

<Section
  id="settings"
  title="Workspace settings"
  lede="Guardrails and publishing defaults for {current.name}. Changes apply to runs that start after you save."
>
  <form class="form" novalidate onsubmit={save} oninput={() => (serverErrors = {})}>
    <fieldset>
      <legend>Refresh guardrails</legend>
      <div class="row">
        <div class="field">
          <label for="settings-cooldownDays">Cooldown after publishing</label>
          <div class="unit">
            <input
              id="settings-cooldownDays"
              type="number"
              min="0"
              max="365"
              step="1"
              inputmode="numeric"
              bind:value={values.cooldownDays}
              onblur={() => touch("cooldownDays")}
              aria-invalid={!!errorFor("cooldownDays")}
              aria-describedby="settings-cooldownDays-help {errorFor('cooldownDays') ? 'settings-cooldownDays-error' : ''}"
            />
            <span class="muted">days</span>
          </div>
          <p class="help small muted" id="settings-cooldownDays-help">How long a published page rests before the agent may refresh it again.</p>
          {@render fieldError("cooldownDays")}
        </div>
        <div class="field">
          <label for="settings-diffBudgetPct">Diff budget</label>
          <div class="unit">
            <input
              id="settings-diffBudgetPct"
              type="number"
              min="1"
              max="100"
              step="any"
              inputmode="decimal"
              bind:value={values.diffBudgetPct}
              onblur={() => touch("diffBudgetPct")}
              aria-invalid={!!errorFor("diffBudgetPct")}
              aria-describedby="settings-diffBudgetPct-help {errorFor('diffBudgetPct') ? 'settings-diffBudgetPct-error' : ''}"
            />
            <span class="muted">% of the page</span>
          </div>
          <p class="help small muted" id="settings-diffBudgetPct-help">The most of a page one refresh may change. Bigger edits fail the diff-budget check.</p>
          {@render fieldError("diffBudgetPct")}
        </div>
      </div>
    </fieldset>

    <fieldset>
      <legend>Publishing</legend>
      <div class="field">
        <span class="label" id="settings-cmsAdapter-label">Default CMS adapter</span>
        <div class="radios" role="radiogroup" aria-labelledby="settings-cmsAdapter-label">
          <label class="radio">
            <input type="radio" name="cmsAdapter" value="github_pr" bind:group={values.cmsAdapter} />
            <span class="opt"><strong>GitHub pull request</strong><span class="small muted">Commits the approved edits to the content repo.</span></span>
          </label>
          <label class="radio">
            <input type="radio" name="cmsAdapter" value="webhook" bind:group={values.cmsAdapter} />
            <span class="opt"><strong>Signed webhook</strong><span class="small muted">Posts an HMAC-signed payload to your CMS endpoint.</span></span>
          </label>
        </div>
        {@render fieldError("cmsAdapter")}
      </div>
      <div class="field">
        <label for="settings-webhookUrl">Webhook URL</label>
        <input
          id="settings-webhookUrl"
          type="url"
          class="wide"
          placeholder="Empty: use the built-in loopback receiver"
          bind:value={values.webhookUrl}
          onblur={() => touch("webhookUrl")}
          aria-invalid={!!errorFor("webhookUrl")}
          aria-describedby="settings-webhookUrl-help {errorFor('webhookUrl') ? 'settings-webhookUrl-error' : ''}"
        />
        <p class="help small muted" id="settings-webhookUrl-help">
          Leave it empty to use the built-in loopback receiver{loopbackUrl ? ` (${loopbackUrl})` : ""}, which records deliveries locally.
          {#if current.cms.webhookSecretConfigured}A signing secret is configured.{:else}No signing secret is configured yet.{/if}
        </p>
        {@render fieldError("webhookUrl")}
      </div>
    </fieldset>

    <fieldset>
      <legend>Weekly schedule</legend>
      <label class="check">
        <input type="checkbox" bind:checked={values.scheduleEnabled} aria-describedby="settings-schedule-cost" />
        <span>Run refreshes on a schedule</span>
      </label>
      <p class="cost" id="settings-schedule-cost">
        <span class="cost-mark" aria-hidden="true"></span>
        <span>Scheduled runs spend LLM budget. Each one drafts, verifies claims and calls the judge with real model calls, up to the run limit below
        on every tick, with nobody watching. It stays off until you turn it on, and every run still waits for approval before publishing.</span>
      </p>
      <div class="row">
        <div class="field">
          <label for="settings-scheduleCron">Cron expression</label>
          <input
            id="settings-scheduleCron"
            type="text"
            class="mono"
            spellcheck="false"
            autocomplete="off"
            bind:value={values.scheduleCron}
            onblur={() => touch("scheduleCron")}
            aria-invalid={!!errorFor("scheduleCron")}
            aria-describedby="settings-scheduleCron-help {errorFor('scheduleCron') ? 'settings-scheduleCron-error' : ''}"
          />
          <p class="help small muted" id="settings-scheduleCron-help">
            Minute, hour, day of month, month, day of week{schedule.data ? `, in ${schedule.data.timezone}` : ""}.
          </p>
          {@render fieldError("scheduleCron")}
        </div>
        <div class="field">
          <label for="settings-scheduleMaxRuns">Max runs per tick</label>
          <div class="unit">
            <input
              id="settings-scheduleMaxRuns"
              type="number"
              min="0"
              max="20"
              step="1"
              inputmode="numeric"
              bind:value={values.scheduleMaxRuns}
              onblur={() => touch("scheduleMaxRuns")}
              aria-invalid={!!errorFor("scheduleMaxRuns")}
              aria-describedby="settings-scheduleMaxRuns-help {errorFor('scheduleMaxRuns') ? 'settings-scheduleMaxRuns-error' : ''}"
            />
            <span class="muted">runs</span>
          </div>
          <p class="help small muted" id="settings-scheduleMaxRuns-help">The top candidates by priority, from 0 to 20.</p>
          {@render fieldError("scheduleMaxRuns")}
        </div>
      </div>
      {#if schedule.data}
        <p class="small muted">
          {#if schedule.data.enabled && schedule.data.nextRunAt}
            Next scheduled run {relTime(schedule.data.nextRunAt)} ({dateTime(schedule.data.nextRunAt)}).
          {:else if schedule.data.enabled}
            Scheduled, but no next run is queued yet.
          {:else}
            The schedule is off.
          {/if}
          {int(schedule.data.recentScheduledRuns.length)} recent scheduled {schedule.data.recentScheduledRuns.length === 1 ? "run" : "runs"}.
          {#if !schedule.data.engine.available}The workflow engine isn't running, so the schedule applies when it next starts.{/if}
        </p>
      {:else if schedule.error}
        <ErrorNotice error={schedule.error} retry={schedule.load} />
      {/if}
    </fieldset>

    {#if serverErrors._form}<p class="err" role="alert">{serverErrors._form}</p>{/if}
    {#if saveError}<ErrorNotice error={saveError} />{/if}

    <div class="actions">
      <Button type="submit" variant="primary" data-testid="settings-save" busy={saving} disabled={!dirty}>Save settings</Button>
      <Button variant="ghost" disabled={!dirty || saving} onclick={reset}>Discard changes</Button>
      <span class="small muted" aria-live="polite">
        {#if dirty}Unsaved changes{:else}Saved. Last updated {relTime(current.updatedAt)}.{/if}
      </span>
    </div>
  </form>
</Section>

<style>
  .form {
    display: grid;
    gap: var(--s-7);
    max-width: 720px;
  }
  fieldset {
    border: 0;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--s-4);
    min-width: 0;
  }
  legend {
    font-size: var(--t-ui);
    font-weight: 600;
    padding: 0;
    margin-bottom: var(--s-3);
  }
  .row {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--s-5);
  }
  .field {
    display: grid;
    gap: var(--s-1);
    align-content: start;
    min-width: 0;
  }
  label,
  .label {
    font-weight: 500;
  }
  .unit {
    display: flex;
    gap: var(--s-2);
    align-items: center;
  }
  .unit input {
    width: 112px;
  }
  .wide {
    width: 100%;
  }
  .mono {
    font-family: var(--font-mono);
  }
  input[aria-invalid="true"] {
    border-color: var(--bad);
  }
  .err {
    color: var(--bad);
  }
  .radios {
    display: grid;
    gap: var(--s-2);
  }
  .radio,
  .check {
    display: flex;
    gap: var(--s-2);
    align-items: baseline;
    font-weight: 400;
    cursor: pointer;
    min-height: 24px;
  }
  .radio input,
  .check input {
    flex-shrink: 0;
    transform: translateY(2px);
  }
  .opt {
    display: grid;
    gap: 1px;
  }
  /* A cost warning: needs your attention, so the hollow review mark (never orange, never a tint behind text). */
  .cost {
    display: flex;
    gap: var(--s-2);
    align-items: baseline;
    max-width: var(--measure);
    padding: var(--s-3);
    border: 1px solid var(--line);
    border-radius: var(--r-2);
    background: var(--surface);
  }
  .cost-mark {
    flex-shrink: 0;
    width: 8px;
    height: 8px;
    border-radius: var(--r-px);
    box-shadow: inset 0 0 0 1.5px var(--review-ring);
    transform: translateY(-1px);
  }
  .actions {
    display: flex;
    gap: var(--s-2) var(--s-3);
    align-items: center;
    flex-wrap: wrap;
    padding-top: var(--s-4);
    border-top: 1px solid var(--line);
  }
  @media (max-width: 719px) {
    .row {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
