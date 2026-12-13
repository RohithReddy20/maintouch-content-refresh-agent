import type { ApiHealth } from "./api";

/** A queue-only API can accept jobs for another process. Its own CLI login is not authoritative. */
export function availability(health?: ApiHealth | null) {
  const worker = health?.worker;
  const queueOffline = worker?.enabled === false || worker?.started === false;
  const separateWorker = !queueOffline && worker?.started === true && worker.workersRunning === false;
  const modelUnavailable = !separateWorker && health?.llm?.readiness?.status === "unavailable";
  return { queueOffline, separateWorker, modelUnavailable };
}
