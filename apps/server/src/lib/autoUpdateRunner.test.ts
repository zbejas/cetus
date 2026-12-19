import { describe, expect, test } from "bun:test";
import {
  computeRetryDelayMs,
  dependentServices,
  evaluateHealthTimeout,
  healthcheckIntervalMs,
  slowHealthcheckServices,
  unreadyServices,
} from "./autoUpdateRunner.ts";

describe("dependent services", () => {
  test("finds services that share a network namespace", () => {
    const services = {
      gluetun: { image: "qmcgaw/gluetun" },
      qbittorrent: { image: "linuxserver/qbittorrent", network_mode: "service:gluetun" },
      sonarr: { image: "linuxserver/sonarr", network_mode: "service:gluetun" },
      other: { image: "nginx" },
    };
    expect(dependentServices(services, ["gluetun"]).sort()).toEqual(["qbittorrent", "sonarr"]);
  });

  test("ignores depends_on because it is startup ordering only", () => {
    expect(dependentServices({
      db: { image: "postgres" },
      cache: { image: "redis" },
      app: { image: "app", depends_on: ["db"] },
      worker: { image: "worker", depends_on: { cache: { condition: "service_healthy" } } },
    }, ["db", "cache"])).toEqual([]);
  });

  test("finds ipc, pid, volumes_from, and links dependants", () => {
    expect(dependentServices({
      source: { image: "source" },
      ipcUser: { image: "app", ipc: "service:source" },
      pidUser: { image: "app", pid: "service:source" },
      volumeUser: { image: "app", volumes_from: ["source:ro"] },
      linked: { image: "app", links: ["source:alias"] },
      external: { image: "app", volumes_from: ["container:something"] },
    }, ["source"]).sort()).toEqual(["ipcUser", "linked", "pidUser", "volumeUser"]);
  });

  test("ignores selected services and unrelated stacks", () => {
    expect(dependentServices({ a: { image: "a" }, b: { image: "b" } }, ["a"])).toEqual([]);
  });
});

describe("health gate blockers", () => {
  test("names services that are starting, restarting, or missing", () => {
    const rows = [
      { Service: "bazarr", State: "running", Health: "starting" },
      { Service: "sonarr", State: "running", Health: "healthy" },
      { Service: "gluetun", State: "restarting", ExitCode: 1 },
      { Service: "cross-seed", State: "running" },
    ];
    expect(unreadyServices(rows, ["bazarr", "sonarr", "gluetun", "cross-seed", "radarr"])).toEqual([
      "bazarr (running, health starting)",
      "gluetun (restarting, exit 1)",
      "radarr (missing)",
    ]);
  });

  test("reports exited services even without a nonzero exit code", () => {
    expect(unreadyServices([{ Service: "worker", State: "exited", ExitCode: 0 }], ["worker"])).toEqual([
      "worker (exited)",
    ]);
  });
});

describe("health gate timeout outcome", () => {
  test("accepts running services whose health check has not completed", () => {
    const rows = [
      { Service: "byparr", State: "running", Health: "starting" },
      { Service: "sonarr", State: "running", Health: "healthy" },
    ];
    expect(evaluateHealthTimeout(rows, ["byparr", "sonarr"])).toEqual({
      pass: true,
      starting: ["byparr"],
      blockers: ["byparr (running, health starting)"],
    });
  });

  test("fails when a starting service is joined by an unhealthy or restarting one", () => {
    const rows = [
      { Service: "byparr", State: "running", Health: "starting" },
      { Service: "gluetun", State: "restarting", ExitCode: 1 },
    ];
    expect(evaluateHealthTimeout(rows, ["byparr", "gluetun"])).toEqual({
      pass: false,
      starting: ["byparr"],
      blockers: ["byparr (running, health starting)", "gluetun (restarting, exit 1)"],
    });
    expect(evaluateHealthTimeout([
      { Service: "sonarr", State: "running", Health: "unhealthy" },
    ], ["sonarr"]).pass).toBe(false);
  });

  test("does not pass when every service is ready but never stayed running", () => {
    expect(evaluateHealthTimeout([
      { Service: "sonarr", State: "running", Health: "healthy" },
    ], ["sonarr"])).toEqual({
      pass: false,
      starting: [],
      blockers: [],
    });
  });
});

describe("retry delay computation", () => {
  test("uses retry-after seconds with a 1s default and a 100ms floor", () => {
    expect(computeRetryDelayMs(null, () => 0)).toBe(1_000);
    expect(computeRetryDelayMs(undefined, () => 0)).toBe(1_000);
    expect(computeRetryDelayMs(5, () => 0)).toBe(5_000);
    expect(computeRetryDelayMs(0.01, () => 0)).toBe(100);
  });

  test("adds up to max(250ms, 20% of base) of jitter", () => {
    expect(computeRetryDelayMs(null, () => 1)).toBe(1_250);
    expect(computeRetryDelayMs(10, () => 0)).toBe(10_000);
    expect(computeRetryDelayMs(10, () => 0.5)).toBe(11_000);
    expect(computeRetryDelayMs(10, () => 1)).toBe(12_000);
    expect(computeRetryDelayMs(0.01, () => 1)).toBe(350);
  });

  test("caps the delay at 60 seconds", () => {
    expect(computeRetryDelayMs(60, () => 0)).toBe(60_000);
    expect(computeRetryDelayMs(60, () => 1)).toBe(60_000);
    expect(computeRetryDelayMs(120, () => 0)).toBe(60_000);
  });
});

describe("healthcheck interval parsing", () => {
  test("converts nanoseconds to milliseconds", () => {
    expect(healthcheckIntervalMs(30_000_000_000)).toBe(30_000);
    expect(healthcheckIntervalMs(500_000_000)).toBe(500);
    expect(healthcheckIntervalMs("30000000000")).toBe(30_000);
  });

  test("handles null, zero, and disabled health checks", () => {
    expect(healthcheckIntervalMs(null)).toBeNull();
    expect(healthcheckIntervalMs(undefined)).toBeNull();
    expect(healthcheckIntervalMs(0)).toBeNull();
    expect(healthcheckIntervalMs(-1)).toBeNull();
    expect(healthcheckIntervalMs({ Test: ["NONE"] })).toBeNull();
    expect(healthcheckIntervalMs({ Disable: true, Interval: 30_000_000_000 })).toBeNull();
    expect(healthcheckIntervalMs({ Test: ["CMD", "true"], Interval: 30_000_000_000 })).toBe(30_000);
  });

  test("finds services whose health interval exceeds the grace period", () => {
    const intervals = {
      api: 30_000,
      slow: 300_000,
      edge: 90_000,
      none: null,
    };
    expect(slowHealthcheckServices(intervals, ["api", "slow", "edge", "none", "missing"], 90_000)).toEqual(["slow"]);
    expect(slowHealthcheckServices(new Map<string, number | null>([
      ["api", 30_000],
      ["slow", 300_000],
    ]), ["api", "slow"], 90_000)).toEqual(["slow"]);
  });
});
