<script lang="ts">
  import { getSchedule } from "$lib/api";
  import { dateTime, int, relTime } from "$lib/format";
  import { resource } from "$lib/resource.svelte";
  import ErrorNotice from "$lib/ui/ErrorNotice.svelte";
  import type { SettingsValues, SettingsField, FieldErrors } from "./settings-form";

  let { workspaceId, values = $bindable(), errors }: {
    workspaceId: string; values: SettingsValues; errors: FieldErrors;
  } = $props();
  const schedule = resource(signal => getSchedule(workspaceId, signal));
  $effect(() => { schedule.load(); });
  const errorFor = (field: SettingsField) => errors[field];
</script>

{#snippet fieldError(field: SettingsField)}
  {@const msg = errorFor(field)}
  {#if msg}<p class="err small" id="settings-{field}-error">{msg}</p>{/if}
{/snippet}

    <fieldset>
      <legend>Refresh limits</legend>
      <div class="row">
        <div class="field">
          <label for="settings-cooldownDays">Refresh cooldown</label>
          <div class="unit">
            <input
              id="settings-cooldownDays"
              type="number"
              min="0"
              max="365"
              step="1"
              inputmode="numeric"
              bind:value={values.cooldownDays}
              aria-invalid={!!errorFor("cooldownDays")}
              aria-describedby="settings-cooldownDays-help {errorFor('cooldownDays') ? 'settings-cooldownDays-error' : ''}"
            />
            <span class="muted">days</span>
          </div>
          <p class="help small muted" id="settings-cooldownDays-help">How long a page rests after publishing or after the agent finds no changes are needed.</p>
          {@render fieldError("cooldownDays")}
        </div>
        <div class="field">
          <label for="settings-diffBudgetPct">Maximum change</label>
          <div class="unit">
            <input
              id="settings-diffBudgetPct"
              type="number"
              min="1"
              max="100"
              step="any"
              inputmode="decimal"
              bind:value={values.diffBudgetPct}
              aria-invalid={!!errorFor("diffBudgetPct")}
              aria-describedby="settings-diffBudgetPct-help {errorFor('diffBudgetPct') ? 'settings-diffBudgetPct-error' : ''}"
            />
            <span class="muted">% of the page</span>
          </div>
          <p class="help small muted" id="settings-diffBudgetPct-help">Larger edits will be blocked.</p>
          {@render fieldError("diffBudgetPct")}
        </div>
      </div>
    </fieldset>

    <fieldset>
      <legend>Schedule</legend>
      <label class="check">
        <input type="checkbox" bind:checked={values.scheduleEnabled} aria-describedby="settings-schedule-cost" />
        <span>Run refreshes on a schedule</span>
      </label>
      <p class="cost" id="settings-schedule-cost">
        <span class="cost-mark" aria-hidden="true"></span>
        <span>Each scheduled run uses your configured model account to assess a page, draft changes and check any proposed edits.
        Publishing still requires your approval.</span>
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
            aria-invalid={!!errorFor("scheduleCron")}
            aria-describedby="settings-scheduleCron-help {errorFor('scheduleCron') ? 'settings-scheduleCron-error' : ''}"
          />
          <p class="help small muted" id="settings-scheduleCron-help">
            Minute, hour, day of month, month, day of week{schedule.data ? `, in ${schedule.data.timezone}` : ""}.
          </p>
          {@render fieldError("scheduleCron")}
        </div>
        <div class="field">
          <label for="settings-scheduleMaxRuns">Pages per run</label>
          <div class="unit">
            <input
              id="settings-scheduleMaxRuns"
              type="number"
              min="0"
              max="20"
              step="1"
              inputmode="numeric"
              bind:value={values.scheduleMaxRuns}
              aria-invalid={!!errorFor("scheduleMaxRuns")}
              aria-describedby="settings-scheduleMaxRuns-help {errorFor('scheduleMaxRuns') ? 'settings-scheduleMaxRuns-error' : ''}"
            />
            <span class="muted">runs</span>
          </div>
          <p class="help small muted" id="settings-scheduleMaxRuns-help">Up to 20 pages in priority order. Zero skips all pages.</p>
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
            Saved schedule is off.
          {/if}
          {int(schedule.data.recentScheduledRuns.length)} recent scheduled {schedule.data.recentScheduledRuns.length === 1 ? "run" : "runs"}.
          {#if !schedule.data.engine.available}The workflow engine isn't running, so the schedule applies when it next starts.{/if}
        </p>
      {:else if schedule.error}
        <ErrorNotice error={schedule.error} retry={schedule.load} />
      {/if}
    </fieldset>

<style>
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
  label {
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
  .mono {
    min-width: 0;
    font-family: var(--font-mono);
  }
  input[aria-invalid="true"] {
    border-color: var(--bad);
  }
  .err {
    color: var(--bad);
  }
  .check {
    display: flex;
    gap: var(--s-2);
    align-items: baseline;
    font-weight: 400;
    cursor: pointer;
    min-height: 40px;
  }
  .check input {
    flex-shrink: 0;
    transform: translateY(2px);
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
  @media (max-width: 719px) {
    .row {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
