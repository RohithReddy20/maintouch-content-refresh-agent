import { router } from "$lib/router.svelte";

/** Use the same protection for Escape, the close button, Cancel and route changes. */
export function guardReviewDialog(dirty: () => boolean, busy: () => boolean, close: () => void) {
  $effect(() => {
    if (dirty()) return router.protect("review");
  });
  return () => {
    if (!busy() && (!dirty() || window.confirm("Discard your unsaved review details?"))) close();
  };
}
