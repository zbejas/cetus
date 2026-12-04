import { describe, expect, test } from "bun:test";
import { dependentServices, evaluateHealthTimeout, unreadyServices } from "./autoUpdateRunner.ts";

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

  test("finds depends_on in list and map form", () => {
    expect(dependentServices({
      db: { image: "postgres" },
      cache: { image: "redis" },
      app: { image: "app", depends_on: ["db"] },
      worker: { image: "worker", depends_on: { cache: { condition: "service_healthy" } } },
    }, ["db", "cache"]).sort()).toEqual(["app", "worker"]);
  });

  test("finds volumes_from and links", () => {
    expect(dependentServices({
      source: { image: "source" },
      volumeUser: { image: "app", volumes_from: ["source:ro"] },
      linked: { image: "app", links: ["source:alias"] },
      external: { image: "app", volumes_from: ["container:something"] },
    }, ["source"]).sort()).toEqual(["linked", "volumeUser"]);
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
