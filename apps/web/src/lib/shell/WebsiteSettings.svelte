<script lang="ts">
  import { onDestroy, tick, untrack } from "svelte";
  import { resource } from "$lib/resource.svelte";
  import RefreshSettings from "../../views/brand/SettingsForm.svelte";
  import { issuesToFieldErrors, valuesFromWorkspace, settingsPatch, validateSettings, type FieldErrors, type SettingsField } from "../../views/brand/settings-form";
  import { ApiError, errorMessage, getCmsHealth, updateSettings, type GithubTarget, type SettingsPatch, type WorkspaceDetail } from "$lib/api";
  import { router } from "$lib/router.svelte";
  import { toast } from "$lib/toast.svelte";
  import Button from "$lib/ui/Button.svelte";
  import Modal from "$lib/ui/Modal.svelte";
  import { workspace } from "$lib/workspace.svelte";

  const panels = ["Site", "Publishing", "Refreshes"] as const;
  type Panel = typeof panels[number];
  let { site, start, onclose }: { site: WorkspaceDetail; start: Panel; onclose: () => void } = $props();
  let panel = $state<Panel>(untrack(() => start));
  const uid = $props.id();
  const initial = untrack(() => site);
  const original = initial.github;
  const base = valuesFromWorkspace(initial);
  let values = $state({ ...base });
  let submitted = $state(false);
  let serverErrors = $state<FieldErrors>({});
  const validation = $derived(validateSettings(values));
  const errors = $derived<FieldErrors>({ ...(submitted ? validation : {}), ...serverErrors });
  const health = resource(signal => getCmsHealth(initial.id, signal));
  $effect(() => { if (panel === "Publishing") health.load(); });
  const check = $derived(health.data?.adapters.find(a => a.adapterType === values.cmsAdapter));
  let open = $state(true);
  let name = $state(initial.name);
  let sitemap = $state(initial.sitemapUrl ?? "");
  let mode = $state<GithubTarget["mode"]>(original?.mode ?? "inherit");
  let repo = $state(original?.repo ?? "");
  let branch = $state(original?.baseBranch ?? "");
  let directory = $state(original?.contentDir ?? "content");
  let saving = $state(false);
  let error = $state("");
  let disposed = false;
  onDestroy(() => { disposed = true; });

  const target = $derived<GithubTarget>(mode === "remote"
    ? { mode, repo: repo.trim(), baseBranch: branch.trim() || null, contentDir: directory.trim() || "content" }
    : { mode });

  const changes = $derived.by((): SettingsPatch => {
    const patch = settingsPatch(values, base);
    if (name.trim() !== initial.name) patch.name = name.trim();
    if (sitemap.trim() !== (initial.sitemapUrl ?? "")) patch.sitemapUrl = sitemap.trim() || null;
    const targetChanged = mode !== (original?.mode ?? "inherit") || (mode === "remote" && (
      target.repo !== original?.repo || target.baseBranch !== (original?.baseBranch || null)
      || target.contentDir !== (original?.contentDir || "content")
    ));
    if (targetChanged) patch.github = target;
    return patch;
  });
  const dirty = $derived(Object.keys(changes).length > 0);
  let release: (() => void) | undefined;
  $effect(() => {
    if (!dirty) return;
    release = router.protect("settings");
    return release;
  });

  // A successful save or explicit Discard is already a decision. Escape and
  // the close button go through the same navigation check as browser Back.
  function finish() {
    release?.();
    onclose();
  }

  const remote = $derived(mode === "remote" || (mode === "inherit" && original?.effectiveMode === "remote"));
  const gitLabel = $derived(remote ? "GitHub pull request" : "Local Git mirror");
  const webhook = $derived(values.cmsAdapter === "webhook");
  const targetEdited = $derived(webhook ? changes.webhookUrl !== undefined : !!changes.github);
  const panelFor = (field: string): Panel => {
    if (["github", "cmsAdapter", "webhookUrl"].includes(field.split(".")[0]!)) return "Publishing";
    if (field === "name" || field === "sitemapUrl") return "Site";
    return "Refreshes";
  };
  const changed = $derived(new Set(Object.keys(changes).map(panelFor)));

  async function invalid(section: Panel, id: string, message: string) {
    panel = section;
    error = message;
    await tick();
    document.getElementById(id)?.focus();
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (saving || !dirty) return;
    error = "";
    submitted = true;
    serverErrors = {};
    if (!name.trim()) return invalid("Site", uid + "-name", "Enter a workspace name.");
    if (changes.sitemapUrl) {
      try {
        const url = new URL(changes.sitemapUrl);
        if (url.origin !== new URL(initial.siteUrl).origin || url.username || url.password) throw new Error();
      } catch { return invalid("Site", uid + "-sitemap", "Use a sitemap URL on this website."); }
    }
    if (changes.github && target.mode === "remote" && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(target.repo ?? "")) {
      return invalid("Publishing", uid + "-repo", "Enter a GitHub repository as owner/repository.");
    }
    const bad = Object.keys(validation)[0] as SettingsField | undefined;
    if (bad) return invalid(panelFor(bad), "settings-" + bad, validation[bad]!);
    saving = true;
    try {
      const result = await updateSettings(initial.id, changes);
      await workspace.reload();
      toast.push({ tone: "ok", title: "Website settings saved", body: result.schedulesNote || initial.siteUrl });
      if (!disposed && workspace.id === initial.id) finish();
    } catch (err) {
      const issues = err instanceof ApiError && Array.isArray(err.details) ? err.details : [];
      serverErrors = issuesToFieldErrors(issues);
      if (issues[0]?.path) panel = panelFor(String(issues[0].path));
      error = issues.length ? issues.map((issue) => issue.message ?? String(issue)).join(" ") : errorMessage(err);
    } finally { saving = false; }
  }
</script>

<Modal bind:open title="Website settings" width="620px" onrequestclose={() => { if (!saving) onclose(); }} testid="website-settings">
  <form id="{uid}-form" inert={saving} novalidate onsubmit={save} oninput={() => { error = ""; serverErrors = {}; }}>
    <div class="header">
      <p class="site">{initial.siteUrl}</p>
      <div class="switcher" role="group" aria-label="Website settings sections">
        {#each panels as entry (entry)}
          <button type="button" aria-pressed={entry === panel} onclick={() => { panel = entry; error = ""; }}>
            {entry}{#if changed.has(entry)}<span aria-hidden="true" class="dot"></span><span class="visually-hidden"> (unsaved)</span>{/if}
          </button>
        {/each}
      </div>
    </div>
    {#if panel === "Site"}
    <label for="{uid}-name">Workspace name
      <input id="{uid}-name" type="text" bind:value={name} required maxlength="120" />
    </label>
    <div class="field">
      <label for="{uid}-sitemap">Sitemap URL</label>
      <input id="{uid}-sitemap" type="url" inputmode="url" autocomplete="off" spellcheck="false" bind:value={sitemap} placeholder={`${initial.siteUrl}/sitemap.xml`} aria-describedby="{uid}-discovery" />
      <p class="hint" id="{uid}-discovery">Leave blank to restore automatic sitemap discovery.</p>
    </div>
    <div class="overview">
      <button type="button" onclick={() => (panel = "Publishing")}>
        <span>Default delivery</span><strong>{webhook ? values.webhookUrl.trim() ? "Signed webhook" : "Local receiver" : gitLabel}</strong>
        <span aria-hidden="true">→</span>
      </button>
      <button type="button" onclick={() => (panel = "Refreshes")}>
        <span>Schedule</span><strong>{values.scheduleEnabled ? "On" : "Off"}</strong>
        <span aria-hidden="true">→</span>
      </button>
    </div>
    <div class="archive">
      <div><strong>Archive website</strong>
        <p class="hint">{dirty ? "Save or discard your changes first." : "Pause automatic work and keep the review history."}</p>
      </div>
      <Button disabled={dirty || saving} aria-haspopup="dialog" data-testid="archive-open"
        onclick={() => router.setQuery({ settings: "archive", ...(router.query.section === "settings" ? { section: null } : {}) })}>Archive…</Button>
    </div>
    {:else if panel === "Publishing"}
    <label for="{uid}-default">Default delivery
      <select id="{uid}-default" bind:value={values.cmsAdapter}>
        <option value="github_pr">{gitLabel}</option>
        <option value="webhook">Signed webhook</option>
      </select>
    </label>
    <fieldset>
      <legend>GitHub publishing target</legend>
      <select aria-label="GitHub publishing target" bind:value={mode}>
        <option value="local">Local git mirror</option>
        <option value="remote">GitHub repository</option>
        {#if !original || original.mode === "inherit"}<option value="inherit">Use server settings</option>{/if}
      </select>
      {#if mode === "remote"}
        <label for="{uid}-repo">Repository
          <input id="{uid}-repo" type="text" placeholder="owner/repository" bind:value={repo} required autocapitalize="none" spellcheck="false" />
        </label>
        <div class="pair">
          <label for="{uid}-branch">Base branch
            <input id="{uid}-branch" type="text" placeholder="Repository default" bind:value={branch} autocapitalize="none" spellcheck="false" />
          </label>
          <label for="{uid}-directory">Content directory
            <input id="{uid}-directory" type="text" placeholder="content" bind:value={directory} autocapitalize="none" spellcheck="false" />
          </label>
        </div>
        <p class="hint">GitHub delivery opens a pull request for review.{#if original && !original.tokenConfigured} Set <code>GITHUB_TOKEN</code> on the API server before publishing.{/if}</p>
      {:else if mode === "local"}
        <p class="hint">Git delivery saves changes on this computer. Your public website stays unchanged.</p>
      {:else}
        <p class="hint">This workspace inherits the server’s GitHub configuration.{#if original} Current destination: {original.effectiveMode === "remote" ? original.repo || "configured GitHub repository" : "local git mirror"}.{/if}</p>
        {#if original?.configurationError}<p class="error" role="alert">{original.configurationError} Choose a local mirror or configure a repository for this website.</p>{/if}
      {/if}
    </fieldset>
    <div class="field">
      <label for="settings-webhookUrl">Webhook URL</label>
      <input id="settings-webhookUrl" type="url" autocomplete="off" spellcheck="false" bind:value={values.webhookUrl}
        aria-invalid={!!errors.webhookUrl} aria-describedby="webhook-help" placeholder="Built-in local receiver" />
      <p class="hint" id="webhook-help">Leave blank to record webhook deliveries locally.
        {#if initial.cms.webhookSecretConfigured}Signing secret configured.{:else}No signing secret configured.{/if}
      </p>
      {#if errors.webhookUrl}<p class="error">{errors.webhookUrl}</p>{/if}
    </div>
    <div class="readiness" role="status">
      {#if targetEdited}
        Save and reopen to check the changed destination.
      {:else if health.loading}
        Checking the selected destination…
      {:else if health.error || !check}
        Couldn’t check this destination.
      {:else if check.ok}
        {webhook ? "Webhook" : gitLabel} check passed. The exact change is checked in preview.
      {:else}
        {webhook ? "Webhook" : gitLabel} check failed. Check the server configuration in Runs &amp; reliability.
      {/if}
      {#if !targetEdited}<button type="button" disabled={health.loading} onclick={health.load}>Recheck</button>{/if}
    </div>
    {:else}
      <RefreshSettings workspaceId={initial.id} bind:values {errors} />
    {/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <Button variant="ghost" disabled={saving} onclick={finish}>{dirty ? "Discard" : "Cancel"}</Button>
    <Button type="submit" form="{uid}-form" variant="primary" busy={saving} disabled={!dirty}>Save website settings</Button>
  {/snippet}
</Modal>

<style>
  .header { display: grid; gap: var(--s-3); min-width: 0; }
  .switcher { display: flex; border-bottom: 1px solid var(--line); }
  .switcher button, .overview button, .readiness button {
    appearance: none; background: none; cursor: pointer; border: 0; font: inherit; color: var(--text-2);
    min-height: 44px; display: flex; align-items: center; gap: 5px;
  }
  .switcher button {
    border-bottom: 2px solid transparent; justify-content: center; padding: 0 var(--s-3);
    font-weight: 550; position: relative;
  }
  .switcher button[aria-pressed="true"] { color: var(--ink); border-color: currentColor; }
  .switcher button:hover, .overview button:hover { color: var(--ink); background: var(--wash); }
  .dot { width: 5px; height: 5px; background: var(--review); border-radius: 50%; position: absolute; top: 5px; right: 2px; }
  .archive { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--s-3); padding-top: var(--s-4); border-top: 1px solid var(--line); }
  .overview { border-top: 1px solid var(--line); }
  .overview button { width: 100%; text-align: left; flex-wrap: wrap; gap: var(--s-2); padding: var(--s-2) 0; }
  .overview button + button { border-top: 1px solid var(--line); }
  .overview strong { color: var(--ink); margin-left: auto; }
  .readiness {
    background: var(--wash); padding: var(--s-2) var(--s-3); border-radius: var(--r-2); display: flex;
    align-items: center; justify-content: space-between; gap: var(--s-2); font-size: var(--t-meta);
  }
  .readiness button { text-decoration: underline; color: var(--ink); }
  @media (max-width: 460px) {
    .switcher button { padding-inline: var(--s-1); flex: 1; font-size: 0.8125rem; }
    .overview button { font-size: 0.8125rem; }
  }
  form, fieldset, label { display: grid; min-width: 0; }
  .field { display: grid; gap: var(--s-1); }
  form { gap: var(--s-4); }
  .site, .hint { color: var(--text-2); overflow-wrap: anywhere; }
  .site { font-family: var(--font-mono); font-size: var(--t-meta); }
  fieldset { margin: 0; padding: var(--s-3) 0 0; border: 0; gap: var(--s-3); }
  legend, label { font-weight: 600; }
  label { gap: var(--s-1); }
  input, select { width: 100%; min-width: 0; font-weight: 400; }
  .hint { font-size: var(--t-meta); font-weight: 400; line-height: 1.5; }
  .pair { display: grid; grid-template-columns: 1fr 1fr; gap: var(--s-3); }
  .error { color: var(--bad); overflow-wrap: anywhere; }
  @media (max-width: 440px) { .pair { grid-template-columns: 1fr; } }
</style>
