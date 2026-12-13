<script lang="ts">
  import { changeFact, errorMessage } from "$lib/api";
  import Button from "$lib/ui/Button.svelte";
  import type { Fact } from "./types";

  let { workspaceId, profileId, fact, onchanged }: {
    workspaceId: string; profileId: string; fact: Fact; onchanged: () => void;
  } = $props();
  let editing = $state(false);
  let reason = $state("");
  let busy = $state(false);
  let result = $state("");
  let error = $state("");
  let previous = $state("");
  const action = $derived(fact.retired ? "Restore fact" : "Retire fact");
  const blocked = $derived(fact.retired && (!fact.verifiedVerbatim || fact.quoteMatch === "missing"));
  const revision = $derived(profileId + "/" + fact.sourceHash);

  function start() {
    previous = revision;
    editing = true;
    result = error = reason = "";
  }
  async function save() {
    if (busy || !reason.trim() || previous !== revision || blocked || !fact.sourceHash) return;
    busy = true;
    error = "";
    const retired = !fact.retired;
    try {
      const saved = await changeFact(workspaceId, {
        profileId, factId: fact.id, sourceHash: fact.sourceHash, retired, reason: reason.trim(),
      });
      editing = false;
      result = `Fact ${retired ? "retired" : "restored"} in profile ${saved.version}.`;
      onchanged();
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }
</script>

<div class="decision">
  {#if editing}
    <form onsubmit={e => { e.preventDefault(); void save(); }}>
      <p>{fact.retired
        ? "Restoring makes this fact available again. Recheck the saved quote and its scope first."
        : "Future drafting and verification steps will exclude this fact, even for work in progress. Waiting edits that cite it cannot be approved or published. Existing pages and profile wording stay unchanged."}</p>
      <label>Reason for this change
        <textarea maxlength="300" rows="2" required bind:value={reason} disabled={busy}></textarea>
      </label>
      {#if previous !== revision && !busy}
        <p role="alert">The evidence or profile changed. Cancel and check the latest version first.</p>
      {:else if error}
        <p role="alert">{error}</p>
      {/if}
      <div class="actions">
        <Button type="submit" variant="primary" disabled={blocked || !reason.trim() || previous !== revision} {busy}>{action}</Button>
        <Button disabled={busy} onclick={() => editing = false}>Cancel</Button>
      </div>
    </form>
  {:else if blocked}
    <p>Restore requires a matching quote on the saved page.</p>
  {:else}
    <Button size="sm" variant="ghost" onclick={start}>{action}</Button>
  {/if}
  {#if result}<p role="status">{result}</p>{/if}
</div>

<style>
  .decision, .actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-2); }
  form, label { display: grid; gap: var(--s-2); width: 100%; max-width: var(--measure); min-width: 0; }
  textarea { width: 100%; min-width: 0; resize: vertical; }
  [role="alert"] { color: var(--bad); }
</style>
