<script lang="ts">
  import { GRADE_LABEL, type Grade, type OverallGrade } from "./evals";

  /**
   * A graded change in words, with a square marker (filled = a clear verdict, hollow = mixed or level).
   * The word always carries the meaning; colour only repeats it.
   */
  let { grade }: { grade: Grade | OverallGrade | null } = $props();

  const LABEL: Record<Grade | OverallGrade, string> = { ...GRADE_LABEL, tradeoff: "Tradeoff" };
  const TONE: Record<Grade | OverallGrade, string> = {
    improvement: "ok",
    regression: "bad",
    tradeoff: "review",
    tie: "level",
    noise: "level",
  };
</script>

{#if grade}
  <span class="grade {TONE[grade]}"><i aria-hidden="true"></i>{LABEL[grade]}</span>
{:else}
  <span class="ungraded"><span aria-hidden="true">—</span><span class="visually-hidden">Not graded</span></span>
{/if}

<style>
  .grade {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
    font-weight: 500;
    color: var(--text-2);
  }
  i {
    width: 8px;
    height: 8px;
    flex: none;
    border-radius: var(--r-px);
    box-shadow: inset 0 0 0 1.5px var(--line-strong);
  }
  .ok {
    color: var(--ok);
  }
  .ok i {
    background: var(--ok-fill);
    box-shadow: none;
  }
  .bad {
    color: var(--bad);
  }
  .bad i {
    background: var(--bad-fill);
    box-shadow: none;
  }
  .review {
    color: var(--review);
  }
  .review i {
    box-shadow: inset 0 0 0 1.5px var(--review-ring);
  }
  .ungraded {
    color: var(--text-3);
  }
</style>
