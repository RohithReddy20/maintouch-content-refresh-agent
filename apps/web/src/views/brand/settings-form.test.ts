import { describe, expect, it } from "vitest";
import { changedSummary, cronProblem, issuesToFieldErrors, ratioToPct, settingsPatch, validateSettings, valuesFromWorkspace, type SettingsValues } from "./settings-form";

const ws = {
  cooldownDays: 28,
  diffBudget: 0.45,
  cmsAdapter: "github_pr" as const,
  cms: { adapter: "github_pr" as const, webhookUrl: null, webhookSecretConfigured: false },
  schedule: { enabled: false, cron: "0 6 * * 1", maxRuns: 3 },
};

const base = (): SettingsValues => valuesFromWorkspace(ws);

describe("settings form", () => {
  it("reads values from the workspace, with diffBudget as a percent", () => {
    expect(base()).toEqual({
      cooldownDays: 28,
      diffBudgetPct: 45,
      cmsAdapter: "github_pr",
      webhookUrl: "",
      scheduleEnabled: false,
      scheduleCron: "0 6 * * 1",
      scheduleMaxRuns: 3,
    });
    expect(ratioToPct(0.455)).toBe(45.5);
    expect(ratioToPct(1)).toBe(100);
  });

  it("accepts the workspace's current values", () => {
    expect(validateSettings(base())).toEqual({});
  });

  it("mirrors the API's bounds", () => {
    const e = validateSettings({
      ...base(),
      cooldownDays: 400,
      diffBudgetPct: 0,
      webhookUrl: "ftp://x.example",
      scheduleCron: "0 25 * * 1",
      scheduleMaxRuns: 21,
    });
    expect(Object.keys(e).sort()).toEqual(["cooldownDays", "diffBudgetPct", "scheduleCron", "scheduleMaxRuns", "webhookUrl"]);
    expect(validateSettings({ ...base(), cooldownDays: 2.5 }).cooldownDays).toBeDefined();
    expect(validateSettings({ ...base(), cooldownDays: null }).cooldownDays).toBeDefined();
    expect(validateSettings({ ...base(), diffBudgetPct: 100 })).toEqual({});
    expect(validateSettings({ ...base(), diffBudgetPct: 100.5 }).diffBudgetPct).toBeDefined();
    expect(validateSettings({ ...base(), webhookUrl: "not a url" }).webhookUrl).toBeDefined();
    expect(validateSettings({ ...base(), webhookUrl: "https://hooks.example.com/cms" })).toEqual({});
  });

  it("checks cron expressions like the API", () => {
    expect(cronProblem("0 6 * * 1")).toBeNull();
    expect(cronProblem("*/15 9-17 * * 1-5")).toBeNull();
    expect(cronProblem("0 6 * *")).toMatch(/5 fields/);
    expect(cronProblem("0 6 * * mon")).toMatch(/day of week/);
    expect(cronProblem("0 17-9 * * *")).toMatch(/backwards/);
    expect(cronProblem("*/0 * * * *")).toMatch(/step/);
  });

  it("patches only what changed, in the API's units", () => {
    expect(settingsPatch(base(), base())).toEqual({});
    expect(
      settingsPatch(
        { ...base(), diffBudgetPct: 30, cmsAdapter: "webhook", webhookUrl: "  https://h.example/x ", scheduleCron: " 0  7 * * 1 " },
        base(),
      ),
    ).toEqual({ diffBudget: 0.3, cmsAdapter: "webhook", webhookUrl: "https://h.example/x", scheduleCron: "0 7 * * 1" });
    expect(settingsPatch({ ...base(), webhookUrl: "" }, { ...base(), webhookUrl: "https://h.example/x" })).toEqual({ webhookUrl: null });
    expect(settingsPatch({ ...base(), scheduleEnabled: true, scheduleMaxRuns: 0, cooldownDays: 0 }, base())).toEqual({
      scheduleEnabled: true,
      scheduleMaxRuns: 0,
      cooldownDays: 0,
    });
    expect(settingsPatch({ ...base(), diffBudgetPct: 45.5 }, base())).toEqual({ diffBudget: 0.455 });
  });

  it("maps the API's 400 issues onto fields", () => {
    expect(
      issuesToFieldErrors([
        { path: "diffBudget", message: "Too big" },
        { path: "scheduleCron", message: "bad cron" },
        { path: "", message: "no settings to change" },
        { path: "scheduleCron", message: "again" },
        "junk",
      ]),
    ).toEqual({ diffBudgetPct: "Too big", scheduleCron: "bad cron again", _form: "no settings to change" });
    expect(issuesToFieldErrors(undefined)).toEqual({});
  });

  it("summarizes changed keys in words", () => {
    expect(changedSummary(["cooldownDays", "diffBudget", "scheduleCron"])).toBe("cooldown, diff budget and schedule cron");
    expect(changedSummary(["webhookUrl"])).toBe("webhook URL");
    expect(changedSummary(["someNewKey"])).toBe("some new key");
    expect(changedSummary([])).toBe("nothing");
  });
});
