<script lang="ts">
  /** A unified diff as the API renders it, line-classed (header, hunk range, added, removed, context). */
  let { diff, testid }: { diff: string; testid?: string } = $props();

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
  <!-- Lines wrap (pre-wrap), so the block never needs its own scrollbar; the page or modal scrolls it. -->
  <pre class="udiff" data-testid={testid}>{#each lines as line, i (i)}<span class="ln {line.kind}">{line.text || " "}</span>{/each}</pre>
{:else}
  <p class="muted small" data-testid={testid}>The diff is empty.</p>
{/if}

<style>
  .udiff {
    margin: 0;
    padding: var(--s-2) 0;
    background: var(--canvas);
    border: 1px solid var(--hair);
    border-radius: var(--r-sm);
    font-size: var(--t-xs);
    line-height: 1.55;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .ln {
    display: block;
    padding: 0 var(--s-3);
  }
  .file {
    color: var(--faint);
  }
  .range {
    color: var(--act);
    background: var(--act-tint);
  }
  .add {
    color: var(--ins-ink);
    background: var(--ins-bg);
  }
  .del {
    color: var(--del-ink);
    background: var(--del-bg);
  }
  .ctx {
    color: var(--graphite);
  }
</style>
