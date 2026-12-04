<script lang="ts">
  import { toast } from "../toast.svelte";
</script>

<div class="toasts" aria-live="polite">
  {#each toast.items as t (t.id)}
    <div class="toast {t.tone}" data-testid="toast" role={t.tone === "bad" ? "alert" : "status"}>
      <div class="text">
        <p class="title">{t.title}</p>
        {#if t.body}<p class="small muted">{t.body}</p>{/if}
        {#if t.link}<a href={t.link.href} data-testid="toast-link" onclick={() => toast.dismiss(t.id)}>{t.link.label}</a>{/if}
      </div>
      <button type="button" class="x" aria-label="Dismiss" onclick={() => toast.dismiss(t.id)}>×</button>
    </div>
  {/each}
</div>

<style>
  .toasts {
    position: fixed;
    right: var(--s-5);
    bottom: var(--s-5);
    display: grid;
    gap: var(--s-2);
    z-index: 50;
    width: min(380px, calc(100vw - 32px));
  }
  .toast {
    display: flex;
    gap: var(--s-3);
    justify-content: space-between;
    align-items: flex-start;
    background: var(--card);
    border: 1px solid var(--hair-strong);
    border-left: 3px solid var(--graphite);
    border-radius: var(--r-sm);
    padding: var(--s-3) var(--s-3) var(--s-3) var(--s-4);
    box-shadow: var(--lift);
    animation: rise 160ms ease-out;
  }
  .ok {
    border-left-color: var(--ok);
  }
  .warn {
    border-left-color: var(--warn);
  }
  .bad {
    border-left-color: var(--bad);
  }
  .info {
    border-left-color: var(--act);
  }
  .title {
    font-weight: 600;
  }
  .text {
    display: grid;
    gap: 2px;
    min-width: 0;
  }
  .x {
    border: 0;
    background: transparent;
    color: var(--graphite);
    cursor: pointer;
    font-size: 18px;
    line-height: 1;
  }
  @keyframes rise {
    from {
      transform: translateY(6px);
      opacity: 0;
    }
  }
</style>
