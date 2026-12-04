/**
 * Workspace settings form: values from `WorkspaceDetail`, client-side validation that mirrors the API's bounds
 * (apps/api/src/routes/workspace-actions.ts), a minimal PATCH body, and the API's 400 issues mapped onto fields.
 */
import type { CmsAdapterType, SettingsPatch, WorkspaceDetail } from "$lib/api";

export interface SettingsValues {
  /** Number inputs bind `undefined` (or null) when empty. */
  cooldownDays: number | null | undefined;
  /** diffBudget as a percent (45 for 0.45). */
  diffBudgetPct: number | null | undefined;
  cmsAdapter: CmsAdapterType;
  /** "" = the built-in loopback receiver. */
  webhookUrl: string;
  scheduleEnabled: boolean;
  scheduleCron: string;
  scheduleMaxRuns: number | null | undefined;
}

export type SettingsField = keyof SettingsValues;
export type FieldErrors = Partial<Record<SettingsField | "_form", string>>;

type WorkspaceSettingsSource = Pick<WorkspaceDetail, "cooldownDays" | "diffBudget" | "cmsAdapter" | "cms" | "schedule">;

/** Rounds a 0–1 ratio to a percent with at most one decimal (0.45 → 45, 0.455 → 45.5). */
export function ratioToPct(ratio: number): number {
  return Math.round(ratio * 1000) / 10;
}

export function valuesFromWorkspace(ws: WorkspaceSettingsSource): SettingsValues {
  return {
    cooldownDays: ws.cooldownDays,
    diffBudgetPct: ratioToPct(ws.diffBudget),
    cmsAdapter: ws.cmsAdapter,
    webhookUrl: ws.cms.webhookUrl ?? "",
    scheduleEnabled: ws.schedule.enabled,
    scheduleCron: ws.schedule.cron,
    scheduleMaxRuns: ws.schedule.maxRuns,
  };
}

const CRON_FIELDS: readonly { name: string; min: number; max: number }[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12 },
  { name: "day of week", min: 0, max: 7 },
];

/** Same rules as the API's cron check: 5 numeric fields of `*`, `n`, `a-b`, `x/step` and lists. */
export function cronProblem(expr: string): string | null {
  const parts = expr.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 5) return `Use 5 fields (minute hour day-of-month month day-of-week). This has ${parts.length}.`;
  for (const [i, part] of parts.entries()) {
    const f = CRON_FIELDS[i]!;
    for (const item of part.split(",")) {
      const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(item);
      if (!m) return `The ${f.name} field "${part}" isn't valid.`;
      const nums = [m[2], m[3]].filter((x): x is string => x !== undefined).map(Number);
      if (nums.some((n) => n < f.min || n > f.max)) return `The ${f.name} must be between ${f.min} and ${f.max}.`;
      if (nums.length === 2 && nums[0]! > nums[1]!) return `The ${f.name} range "${part}" runs backwards.`;
      if (m[4] !== undefined && Number(m[4]) < 1) return `The ${f.name} step must be at least 1.`;
    }
  }
  return null;
}

function isInt(n: number | null | undefined): n is number {
  return n != null && Number.isInteger(n);
}

export function validateSettings(v: SettingsValues): FieldErrors {
  const e: FieldErrors = {};
  if (!isInt(v.cooldownDays) || v.cooldownDays < 0 || v.cooldownDays > 365) {
    e.cooldownDays = "Enter a whole number of days from 0 to 365.";
  }
  if (v.diffBudgetPct == null || !Number.isFinite(v.diffBudgetPct) || v.diffBudgetPct <= 0 || v.diffBudgetPct > 100) {
    e.diffBudgetPct = "Enter a percentage above 0 and up to 100.";
  }
  const url = v.webhookUrl.trim();
  if (url) {
    let ok = false;
    try {
      const u = new URL(url);
      ok = u.protocol === "http:" || u.protocol === "https:";
    } catch {
      ok = false;
    }
    if (!ok) e.webhookUrl = "Enter a full http(s) URL, or leave it empty to use the built-in receiver.";
    else if (url.length > 2000) e.webhookUrl = "Keep the URL under 2,000 characters.";
  }
  const cron = cronProblem(v.scheduleCron);
  if (cron) e.scheduleCron = cron;
  if (!isInt(v.scheduleMaxRuns) || v.scheduleMaxRuns < 0 || v.scheduleMaxRuns > 20) {
    e.scheduleMaxRuns = "Enter a whole number of runs from 0 to 20.";
  }
  return e;
}

const normCron = (s: string) => s.trim().split(/\s+/).join(" ");

/** Only the fields that differ from `base`, in the API's units. Assumes `next` is valid. */
export function settingsPatch(next: SettingsValues, base: SettingsValues): SettingsPatch {
  const patch: SettingsPatch = {};
  if (next.cooldownDays !== base.cooldownDays && next.cooldownDays != null) patch.cooldownDays = next.cooldownDays;
  if (next.diffBudgetPct !== base.diffBudgetPct && next.diffBudgetPct != null) {
    patch.diffBudget = Math.round(next.diffBudgetPct * 10) / 1000;
  }
  if (next.cmsAdapter !== base.cmsAdapter) patch.cmsAdapter = next.cmsAdapter;
  if (next.webhookUrl.trim() !== base.webhookUrl.trim()) patch.webhookUrl = next.webhookUrl.trim() || null;
  if (next.scheduleEnabled !== base.scheduleEnabled) patch.scheduleEnabled = next.scheduleEnabled;
  if (normCron(next.scheduleCron) !== normCron(base.scheduleCron)) patch.scheduleCron = normCron(next.scheduleCron);
  if (next.scheduleMaxRuns !== base.scheduleMaxRuns && next.scheduleMaxRuns != null) patch.scheduleMaxRuns = next.scheduleMaxRuns;
  return patch;
}

const API_TO_FIELD: Record<string, SettingsField> = {
  cooldownDays: "cooldownDays",
  diffBudget: "diffBudgetPct",
  cmsAdapter: "cmsAdapter",
  webhookUrl: "webhookUrl",
  scheduleEnabled: "scheduleEnabled",
  scheduleCron: "scheduleCron",
  scheduleMaxRuns: "scheduleMaxRuns",
};

/** The API's 400 `details` (`[{path, message}]`) as field errors; unknown paths go to `_form`. */
export function issuesToFieldErrors(details: unknown): FieldErrors {
  const out: FieldErrors = {};
  if (!Array.isArray(details)) return out;
  for (const issue of details) {
    if (typeof issue !== "object" || issue === null) continue;
    const { path, message } = issue as { path?: unknown; message?: unknown };
    if (typeof message !== "string") continue;
    const key = typeof path === "string" ? (API_TO_FIELD[path.split(".")[0] ?? ""] ?? "_form") : "_form";
    out[key] = out[key] ? `${out[key]} ${message}` : message;
  }
  return out;
}

const SETTING_LABELS: Record<string, string> = {
  cooldownDays: "cooldown",
  diffBudget: "diff budget",
  cmsAdapter: "CMS adapter",
  webhookUrl: "webhook URL",
  scheduleEnabled: "schedule on or off",
  scheduleCron: "schedule cron",
  scheduleMaxRuns: "max runs per tick",
  gscMode: "GSC mode",
};

/** The API's `changed` keys as a readable list: "cooldown, diff budget and schedule cron". */
export function changedSummary(keys: readonly string[]): string {
  const labels = keys.map((k) => SETTING_LABELS[k] ?? k.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase());
  if (labels.length <= 1) return labels[0] ?? "nothing";
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}
