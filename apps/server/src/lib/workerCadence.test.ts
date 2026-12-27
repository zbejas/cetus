import { describe, expect, test } from "bun:test";
import {
  DEFAULT_WORKER_SNAPSHOT_MS,
  DEFAULT_WORKER_STATS_MS,
  MAX_WORKER_INTERVAL_MS,
  MIN_WORKER_SNAPSHOT_MS,
  MIN_WORKER_STATS_MS,
  parseIntervalMs,
  parseWorkerCadence,
} from "./workerCadence.ts";

describe("worker cadence", () => {
  test("uses 15s snapshot and 30s stats defaults", () => {
    expect(DEFAULT_WORKER_SNAPSHOT_MS).toBe(15_000);
    expect(DEFAULT_WORKER_STATS_MS).toBe(30_000);
    expect(parseWorkerCadence({})).toEqual({ snapshotMs: 15_000, statsMs: 30_000 });
    expect(parseWorkerCadence({ CETUS_WORKER_SNAPSHOT_MS: undefined })).toEqual({
      snapshotMs: 15_000,
      statsMs: 30_000,
    });
  });

  test("accepts positive integer overrides at or above the minimums", () => {
    expect(MIN_WORKER_SNAPSHOT_MS).toBe(5_000);
    expect(MIN_WORKER_STATS_MS).toBe(10_000);
    expect(parseIntervalMs("5000", 15_000, 5_000)).toBe(5_000);
    expect(parseIntervalMs(" 60000 ", 15_000, 5_000)).toBe(60_000);
    expect(parseWorkerCadence({
      CETUS_WORKER_SNAPSHOT_MS: "45000",
      CETUS_WORKER_STATS_MS: "120000",
    })).toEqual({ snapshotMs: 45_000, statsMs: 120_000 });
  });

  test("falls back to defaults on invalid or below-minimum values", () => {
    for (const value of ["", "abc", "0", "-100", "14999.5", "NaN", "Infinity", "1e4"]) {
      expect(parseIntervalMs(value, 15_000, 5_000)).toBe(15_000);
    }
    expect(parseWorkerCadence({
      CETUS_WORKER_SNAPSHOT_MS: "4999",
      CETUS_WORKER_STATS_MS: "9999",
    })).toEqual({ snapshotMs: 15_000, statsMs: 30_000 });
    expect(parseWorkerCadence({
      CETUS_WORKER_SNAPSHOT_MS: "0",
      CETUS_WORKER_STATS_MS: "not-a-number",
    })).toEqual({ snapshotMs: 15_000, statsMs: 30_000 });
  });

  test("accepts the maximum 32-bit timer interval and falls back above it", () => {
    expect(MAX_WORKER_INTERVAL_MS).toBe(2_147_483_647);
    expect(parseIntervalMs("2147483647", 15_000, 5_000)).toBe(2_147_483_647);
    expect(parseWorkerCadence({
      CETUS_WORKER_SNAPSHOT_MS: "2147483647",
      CETUS_WORKER_STATS_MS: "2147483647",
    })).toEqual({ snapshotMs: 2_147_483_647, statsMs: 2_147_483_647 });
    expect(parseWorkerCadence({
      CETUS_WORKER_SNAPSHOT_MS: "2147483648",
      CETUS_WORKER_STATS_MS: "9999999999",
    })).toEqual({ snapshotMs: 15_000, statsMs: 30_000 });
    expect(parseWorkerCadence({
      CETUS_WORKER_SNAPSHOT_MS: "9999999999",
      CETUS_WORKER_STATS_MS: "2147483648",
    })).toEqual({ snapshotMs: 15_000, statsMs: 30_000 });
  });
});
