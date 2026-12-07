import { describe, expect, test } from "bun:test";
import {
  aggregateTaskRunStatus,
  resolveLifecycleServices,
  taskComposeArgs,
  taskRunConcurrency,
  taskRunSummary,
} from "./taskRunner.ts";

describe("task run aggregation", () => {
  test("all success is success", () => {
    expect(aggregateTaskRunStatus(["success", "success"])).toBe("success");
  });

  test("failed targets mix into partial or failed", () => {
    expect(aggregateTaskRunStatus(["success", "failed"])).toBe("partial");
    expect(aggregateTaskRunStatus(["failed", "skipped"])).toBe("failed");
  });

  test("skips alone are skipped and success plus skips is partial", () => {
    expect(aggregateTaskRunStatus(["skipped", "skipped"])).toBe("skipped");
    expect(aggregateTaskRunStatus([])).toBe("skipped");
    expect(aggregateTaskRunStatus(["success", "skipped"])).toBe("partial");
  });

  test("interruptions win unless a failure exists", () => {
    expect(aggregateTaskRunStatus(["success", "interrupted"])).toBe("interrupted");
    expect(aggregateTaskRunStatus(["running", "success"])).toBe("interrupted");
    expect(aggregateTaskRunStatus(["failed", "interrupted"])).toBe("failed");
  });

  test("summaries count each final status", () => {
    expect(taskRunSummary(["success", "success", "skipped"])).toBe("2 succeeded, 1 skipped");
    expect(taskRunSummary(["failed", "interrupted"])).toBe("1 failed, 1 interrupted");
    expect(taskRunSummary([])).toBe("No targets resolved.");
  });
});

describe("task service grouping", () => {
  test("one compose argument list per target group", () => {
    expect(taskComposeArgs("start")).toEqual(["up", "-d"]);
    expect(taskComposeArgs("start", ["web", "db", "web"])).toEqual(["up", "-d", "web", "db"]);
    expect(taskComposeArgs("stop", ["web"])).toEqual(["stop", "web"]);
    expect(taskComposeArgs("restart", ["web", "db"])).toEqual(["restart", "web", "db"]);
    expect(taskComposeArgs("down", ["web"])).toEqual(["down", "--remove-orphans"]);
    expect(() => taskComposeArgs("update", ["web"])).toThrow();
  });

  test("lifecycle service rules resolve to the effective names", () => {
    expect(resolveLifecycleServices(["web", "db"], [], [])).toEqual({ services: [], error: null });
    expect(resolveLifecycleServices(["web", "db"], [], ["db"])).toEqual({ services: ["web"], error: null });
    expect(resolveLifecycleServices(["web", "db"], ["web", "db"], ["db"])).toEqual({ services: ["web"], error: null });
    expect(resolveLifecycleServices(["web"], ["gone"], [])).toEqual({
      services: [],
      error: "No matching services are indexed for this stack.",
    });
  });

  test("update concurrency is clamped to 1-8 with a default of 2", () => {
    const original = process.env.CETUS_TASK_CONCURRENCY;
    try {
      delete process.env.CETUS_TASK_CONCURRENCY;
      expect(taskRunConcurrency()).toBe(2);
      process.env.CETUS_TASK_CONCURRENCY = "0";
      expect(taskRunConcurrency()).toBe(1);
      process.env.CETUS_TASK_CONCURRENCY = "99";
      expect(taskRunConcurrency()).toBe(8);
      process.env.CETUS_TASK_CONCURRENCY = "3.7";
      expect(taskRunConcurrency()).toBe(3);
      process.env.CETUS_TASK_CONCURRENCY = "not a number";
      expect(taskRunConcurrency()).toBe(2);
    } finally {
      if (original === undefined) delete process.env.CETUS_TASK_CONCURRENCY;
      else process.env.CETUS_TASK_CONCURRENCY = original;
    }
  });
});
