/**
 * Motion helpers (DESIGN_PLAN.md §5). Only transform and opacity animate; exits run faster than entrances; bounce is
 * reserved for success (the user brief; research-skills.md R25 prefers none, so it stays small and rare). Under prefers-reduced-motion every transform is dropped and fades stay at or under 120ms.
 */
import type { TransitionConfig } from "svelte/transition";

export const DUR = { press: 150, exit: 160, enter: 200, toast: 240, modal: 240, reorder: 200, stagger: 40 } as const;

/** cubic-bezier(0.23, 1, 0.32, 1) as a JS easing (strong ease-out for entrances). */
export function easeOut(t: number): number {
  return 1 - Math.pow(1 - t, 4);
}


/** Spring with ~6% overshoot. Success only (an approval landing). */
export function easeSuccess(t: number): number {
  const c = 1.25;
  return 1 + (c + 1) * Math.pow(t - 1, 3) + c * Math.pow(t - 1, 2);
}

export function reducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Enter: fade + rise from `y` px (the edge the element lives on). */
export function rise(_node: Element, { y = 8, duration = DUR.enter, delay = 0 }: { y?: number; duration?: number; delay?: number } = {}): TransitionConfig {
  if (reducedMotion()) return { duration: Math.min(duration, 120), delay: 0, css: (t) => `opacity:${t}` };
  return { duration, delay, easing: easeOut, css: (t, u) => `opacity:${t};transform:translateY(${u * y}px)` };
}

/** Exit: fade (+ a few px back toward its edge), ~0.7x the entrance, still ease-out: it answers a click. */
export function sink(_node: Element, { y = 0, duration = DUR.exit }: { y?: number; duration?: number } = {}): TransitionConfig {
  if (reducedMotion()) return { duration: Math.min(duration, 120), css: (t) => `opacity:${t}` };
  return { duration, easing: easeOut, css: (t, u) => `opacity:${t};transform:translateY(${u * y}px)` };
}

/** Disclosure content: fade + 4px drop; the height snaps (never animate layout). */
export function reveal(_node: Element, { duration = DUR.enter }: { duration?: number } = {}): TransitionConfig {
  if (reducedMotion()) return { duration: 100, css: (t) => `opacity:${t}` };
  return { duration, easing: easeOut, css: (t, u) => `opacity:${t};transform:translateY(${-4 * u}px)` };
}

/** Success pop for a pixel or marker that just turned "ok". */
export function pop(_node: Element, { delay = 0, duration = 320 }: { delay?: number; duration?: number } = {}): TransitionConfig {
  if (reducedMotion()) return { duration: 100, css: (t) => `opacity:${t}` };
  return { delay, duration, easing: easeSuccess, css: (t) => `transform:scale(${0.4 + 0.6 * t})` };
}
