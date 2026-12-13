import { describe, expect, it } from "vitest";
import type { ApiHealth } from "./api";
import { availability } from "./workflow";

const health = (worker: ApiHealth["worker"], status: ApiHealth["llm"]["readiness"]["status"]): ApiHealth => ({
  worker, status: "ok", version: "test", time: "", uptimeSec: 0, db: { ok: true, latencyMs: 0 },
  llm: {
    provider: null, selection: "fixture",
    readiness: { provider: null, authentication: "unknown", detail: "", executableAvailable: null, status },
  },
});

describe("workflow availability", () => {
  it("distinguishes an unavailable queue from a missing model", () => {
    for (const worker of [{ enabled: false }, { enabled: true, started: false }]) {
      expect(availability(health(worker, "ready"))).toEqual({ queueOffline: true, separateWorker: false, modelUnavailable: false });
    }
    expect(availability(health({ enabled: true, started: true, workersRunning: true }, "unavailable"))).toEqual({
      queueOffline: false, separateWorker: false, modelUnavailable: true,
    });
  });

  it("does not require a local CLI login when another process executes jobs", () => {
    expect(availability(health({ enabled: true, started: true, workersRunning: false }, "unavailable"))).toEqual({
      queueOffline: false, separateWorker: true, modelUnavailable: false,
    });
  });

  it("does not treat unknown health as a confirmed outage", () => {
    expect(availability()).toEqual({ queueOffline: false, separateWorker: false, modelUnavailable: false });
    expect(availability(health({ enabled: true }, "unverified")).modelUnavailable).toBe(false);
  });
});
