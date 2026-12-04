/** Shared E2E settings, and the state global setup hands to the specs (via env vars, which workers inherit). */
import path from "node:path";

export const BASE_URL = (process.env.E2E_BASE_URL ?? "http://localhost:5173").replace(/\/+$/, "");
export const OUTPUT_DIR = path.join(import.meta.dirname, ".output");
/** The seeded maintouch.com workspace: read-only, must stay byte-identical. */
export const SEEDED_WORKSPACE_ID = "2a3030fb-364a-4f01-8242-6d1d180157f9";

export interface CloneState {
  workspaceId: string;
  runIds: string[];
  awaitingRunIds: string[];
  /** Run ids of the seeded workspace: mutating requests that name one are blocked in the browser. */
  seededRunIds: string[];
}

const CLONE_ENV = "E2E_CLONE_STATE";
export const SNAPSHOT_ENV = "E2E_SEEDED_SNAPSHOT";

export function setCloneState(state: CloneState): void {
  process.env[CLONE_ENV] = JSON.stringify(state);
}

export function cloneState(): CloneState {
  const raw = process.env[CLONE_ENV];
  if (!raw) throw new Error(`${CLONE_ENV} is not set: the clone is created by e2e/global-setup.ts (run through playwright.config.ts)`);
  return JSON.parse(raw) as CloneState;
}

export function hasCloneState(): boolean {
  return !!process.env[CLONE_ENV];
}
