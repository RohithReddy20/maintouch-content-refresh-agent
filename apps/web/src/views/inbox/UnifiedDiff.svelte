<script lang="ts">
  /**
   * A unified diff as the API renders it: the file view of what ships, so the +/- gutter stays (research-skills.md R4).
   * Added lines are the agent's proposed words (signal tint); removed lines are text-2. Lines wrap, never scroll sideways.
   */
  let { diff }: { diff: string } = $props();

  type Kind = "file" | "range" | "add" | "del" | "ctx";
  const lines = $derived(
    diff
      .replace(/\n$/, "")
      .split("\n")
      .map((text): { text: string; kind: Kind } => {
        if (text.startsWith("+++") || text.startsWith("---")) return { text, kind: "file" };
        if (text.startsWith("@@")) return { text, kind: "range" };
        if (text.startsWith("+")) return { text, kind: "add" };
        if (text.startsWith("-")) return { text, kind: "del" };
        return { text, kind: "ctx" };
      }),
  );
</script>

{#if diff.trim()}
  <pre class="udiff">{#each lines as line, i (i)}<span class="ln {line.kind}">{line.text || " "}</span>{/each}</pre>
{:else}
  <p class="empty">The diff is empty.</p>
{/if}

<style>
  .udiff {
    margin: 0;
    padding: var(--s-2) 0;
    background: var(--surface);
    border: 1px solid var(--line);
    border-radius: var(--r-2);
    font-size: var(--t-meta);
    line-height: 1.55;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .ln {
    display: block;
    padding: 0 var(--s-3);
  }
  .file {
    color: var(--text-3);
  }
  .range {
    color: var(--text-2);
    background: var(--wash);
  }
  .add {
    color: var(--ins-ink);
    background: var(--ins-bg);
  }
  .del {
    color: var(--del-ink);
  }
  .ctx {
    color: var(--text-2);
  }
  .empty {
    color: var(--text-2);
    font-size: var(--t-meta);
  }
</style>
