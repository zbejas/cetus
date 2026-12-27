export const DEFAULT_WORKER_SNAPSHOT_MS = 15_000;
export const MIN_WORKER_SNAPSHOT_MS = 5_000;
export const DEFAULT_WORKER_STATS_MS = 30_000;
export const MIN_WORKER_STATS_MS = 10_000;
export const MAX_WORKER_INTERVAL_MS = 2_147_483_647;

export function parseIntervalMs(raw: string | undefined, fallback: number, minimum: number): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < minimum || value > MAX_WORKER_INTERVAL_MS) return fallback;
  return value;
}

export function parseWorkerCadence(env: Record<string, string | undefined> = process.env) {
  return {
    snapshotMs: parseIntervalMs(
      env.CETUS_WORKER_SNAPSHOT_MS,
      DEFAULT_WORKER_SNAPSHOT_MS,
      MIN_WORKER_SNAPSHOT_MS,
    ),
    statsMs: parseIntervalMs(
      env.CETUS_WORKER_STATS_MS,
      DEFAULT_WORKER_STATS_MS,
      MIN_WORKER_STATS_MS,
    ),
  };
}
