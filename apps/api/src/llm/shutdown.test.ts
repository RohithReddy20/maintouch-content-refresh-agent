import pLimit from "p-limit";
import { expect, it } from "vitest";
import { CliCancelledError, cancelLocalCliCalls, nodeSpawner, runLimited } from "./subprocess.js";

it("cancels active local CLI children and prevents queued or subsequent calls from spawning", async () => {
  const limit = pLimit(1);
  let childStarted!: () => void;
  const started = new Promise<void>(resolve => { childStarted = resolve; });
  const active = runLimited(limit, undefined, () => {
    const child = nodeSpawner({
      command: process.execPath, args: ["-e", "setTimeout(() => {}, 30000)"],
      stdin: "", env: process.env, timeoutMs: 20_000,
    });
    childStarted();
    return child;
  });
  let queuedRan = false;
  const queued = runLimited(limit, undefined, async () => { queuedRan = true; });
  await started;
  const settled = Promise.allSettled([active, queued]);
  cancelLocalCliCalls();
  for (const result of await settled) {
    expect(result).toMatchObject({ status: "rejected", reason: expect.any(CliCancelledError) });
  }
  await expect(runLimited(limit, undefined, async () => { queuedRan = true; })).rejects.toBeInstanceOf(CliCancelledError);
  await limit(async () => {});
  expect(queuedRan).toBe(false);
});
