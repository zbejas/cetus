import fs from "node:fs";
import path from "node:path";
import { composePs, docker } from "./docker.ts";
import { loadComposeServices } from "./composeConfig.ts";
import { isRateLimitError } from "./rateLimit.ts";
import { autoUpdateDisabledByLabel } from "./updateLabels.ts";

export interface AutoUpdateRunConfig {
  services?: string[];
  excludeServices?: string[];
  healthCheck?: boolean;
  rollback?: boolean;
  healthGraceSeconds?: number;
  respectUpdateLabels?: boolean;
}

export interface AutoUpdateTarget {
  dir: string;
  projectName: string;
  composeFile: string;
}

export interface AutoUpdateResult {
  status: "success" | "failed" | "rolled-back" | "skipped";
  message: string;
  rateLimited?: boolean;
}

export function dependentServices(services: Record<string, any>, selected: string[]) {
  const updated = new Set(selected);
  const dependents = new Set<string>();
  for (const [name, definition] of Object.entries(services)) {
    if (!definition || updated.has(name)) continue;
    const dependsOn = definition.depends_on;
    const deps = Array.isArray(dependsOn)
      ? dependsOn.map(String)
      : dependsOn && typeof dependsOn === "object"
        ? Object.keys(dependsOn)
        : [];
    if (deps.some((dep) => updated.has(dep))) {
      dependents.add(name);
      continue;
    }
    const serviceRefs = ["network_mode", "ipc", "pid"]
      .map((field) => String(definition[field] ?? "").trim())
      .map((value) => value.match(/^service:(.+)$/)?.[1] ?? "")
      .filter(Boolean);
    if (serviceRefs.some((ref) => updated.has(ref))) {
      dependents.add(name);
      continue;
    }
    const volumesFrom = Array.isArray(definition.volumes_from)
      ? definition.volumes_from.map(String)
      : typeof definition.volumes_from === "string" ? [definition.volumes_from] : [];
    if (volumesFrom.some((ref: string) => {
      if (ref.startsWith("container:")) return false;
      return updated.has(ref.split(":")[0]);
    })) {
      dependents.add(name);
      continue;
    }
    const links = Array.isArray(definition.links) ? definition.links.map(String) : [];
    if (links.some((ref: string) => updated.has(ref.split(":")[0]))) dependents.add(name);
  }
  return [...dependents];
}

function isOneShot(name: string, service: Record<string, any>) {
  if (service?.["x-cetus-one-shot"] === true) return true;
  return name.startsWith("init") && service?.restart === "no";
}

function atomicWrite(file: string, content: string) {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temp, content);
  fs.renameSync(temp, file);
}

function snapshotCompose(target: AutoUpdateTarget, content: string) {
  const dir = path.join(target.dir, ".cetus", "snapshots");
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  fs.writeFileSync(path.join(dir, `${stamp}-${target.composeFile}`), content);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runAutoUpdate(
  target: AutoUpdateTarget,
  config: AutoUpdateRunConfig,
  emit: (text: string) => void,
): Promise<AutoUpdateResult> {
  const composePath = path.join(target.dir, target.composeFile);
  if (!fs.existsSync(composePath)) {
    emit(`[cetus] Compose file missing: ${composePath}\n`);
    return { status: "failed", message: "Compose file missing." };
  }

  const previousCompose = fs.readFileSync(composePath, "utf8");
  snapshotCompose(target, previousCompose);
  const services = await loadComposeServices(target.dir, target.projectName, target.composeFile);
  const excluded = new Set(config.excludeServices ?? []);
  const labelSkipped = new Set(
    Object.keys(services).filter((name) => config.respectUpdateLabels === true && autoUpdateDisabledByLabel(services[name])),
  );
  for (const name of labelSkipped) {
    emit(`[cetus] Skipping ${name}: updates are disabled by label.\n`);
  }
  const selected = (config.services?.length
    ? config.services.filter((name) => services[name])
    : Object.keys(services)
  ).filter((name) => !services[name]?.build && !excluded.has(name) && !labelSkipped.has(name));
  if (!selected.length) {
    if (config.respectUpdateLabels && labelSkipped.size > 0) {
      emit("[cetus] Every selected service disables updates by label. Nothing was pulled.\n");
      return { status: "skipped", message: "Updates are disabled by label for every selected service." };
    }
    emit("[cetus] No pullable services selected for auto-update. Locally built images need an external build step.\n");
    return { status: "failed", message: "No pullable services selected." };
  }

  const previousImages = new Map<string, { imageRef: string; imageId: string }>();
  let psRows: Record<string, any>[] = [];
  try {
    psRows = await composePs(target.dir, target.projectName);
    for (const serviceName of selected) {
      const row = psRows.find((entry) => entry.Service === serviceName);
      const imageRef = row?.Image
        ? String(row.Image)
        : services[serviceName]?.image
          ? String(services[serviceName].image)
          : null;
      if (!row?.ID || !imageRef || imageRef.includes("@sha256:")) continue;
      const inspected = await docker(["inspect", "--format", "{{.Image}}", String(row.ID)], { timeoutMs: 10_000 });
      if (inspected.exitCode === 0) {
        const imageId = inspected.stdout.trim();
        if (imageId) previousImages.set(serviceName, { imageRef, imageId });
      }
    }
  } catch (error) {
    emit(`[cetus] Could not record current images: ${error instanceof Error ? error.message : String(error)}\n`);
  }

  const runningServices = new Set(psRows.map((row) => String(row.Service ?? "")).filter(Boolean));
  const dependents = dependentServices(services, selected).filter((name) => runningServices.has(name));
  const forceWholeStack = dependents.length > 0;
  if (forceWholeStack) {
    emit(`[cetus] ${selected.join(", ")} has dependants (${dependents.join(", ")}). Recreating the whole stack so they reconnect.\n`);
  }

  const run = async (args: string[], label: string, capture?: (text: string) => void) => {
    emit(`[cetus] $ docker compose -p ${target.projectName} ${args.join(" ")}\n`);
    const proc = Bun.spawn(["docker", "compose", "-p", target.projectName, ...args], {
      cwd: target.dir,
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const pump = async (stream: ReadableStream<Uint8Array>, prefix = "") => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = prefix + decoder.decode(value, { stream: true });
        emit(text);
        capture?.(text);
      }
    };
    await Promise.all([pump(proc.stdout), pump(proc.stderr, "[stderr] ")]);
    const exitCode = await proc.exited;
    if (exitCode !== 0) emit(`[cetus] ${label} exited with code ${exitCode}\n`);
    return exitCode;
  };

  let pullOutput = "";
  const pullExit = await run(["pull", ...selected], "pull", (text) => {
    pullOutput = `${pullOutput}${text}`.slice(-40_000);
  });
  if (pullExit !== 0) {
    return {
      status: "failed",
      message: "Image pull failed. Nothing was recreated.",
      rateLimited: isRateLimitError(pullOutput),
    };
  }

  const upArgs = forceWholeStack
    ? ["up", "-d", "--remove-orphans", "--force-recreate"]
    : ["up", "-d", "--remove-orphans"];
  const upExit = await run(upArgs, "up");
  if (upExit !== 0) {
    if (config.rollback === false) return { status: "failed", message: "Compose up failed." };
    return rollback(target, previousCompose, previousImages, selected, emit);
  }

  if (config.healthCheck === false) {
    return { status: "success", message: "Images updated and containers recreated." };
  }

  const healthTargets = forceWholeStack
    ? Object.keys(services).filter((name) => runningServices.has(name))
    : selected;
  const health = await waitForHealth(target, services, healthTargets, config, emit);
  if (health.ok) {
    return {
      status: "success",
      message: health.starting?.length
        ? `Images updated and containers are running. Health checks were still starting for ${health.starting.join(", ")}.`
        : "Images updated and health checks passed.",
    };
  }

  emit("[cetus] Health gate failed after update.\n");
  if (config.rollback === false) {
    return { status: "failed", message: "Health gate failed. Rollback is disabled." };
  }
  return rollback(target, previousCompose, previousImages, selected, emit);
}

export function unreadyServices(rows: Record<string, any>[], expected: string[]) {
  return expected.flatMap((name) => {
    const row = rows.find((entry) => entry.Service === name);
    if (!row) return [`${name} (missing)`];
    const state = String(row.State ?? "").toLowerCase();
    const health = String(row.Health ?? "").toLowerCase();
    if (state === "running" && health !== "starting" && health !== "unhealthy") return [];
    const details = [state || "unknown"];
    if (health) details.push(`health ${health}`);
    const exitCode = Number(row.ExitCode);
    if (state !== "running" && Number.isFinite(exitCode) && exitCode !== 0) details.push(`exit ${exitCode}`);
    return [`${name} (${details.join(", ")})`];
  });
}

export function stillStartingServices(rows: Record<string, any>[], expected: string[]) {
  return expected.filter((name) => {
    const row = rows.find((entry) => entry.Service === name);
    return String(row?.State ?? "").toLowerCase() === "running"
      && String(row?.Health ?? "").toLowerCase() === "starting";
  });
}

export function evaluateHealthTimeout(rows: Record<string, any>[], expected: string[]) {
  const blockers = unreadyServices(rows, expected);
  const starting = stillStartingServices(rows, expected);
  return {
    pass: starting.length > 0 && blockers.length === starting.length,
    starting,
    blockers,
  };
}

interface HealthGateResult {
  ok: boolean;
  starting?: string[];
}

async function waitForHealth(
  target: AutoUpdateTarget,
  services: Record<string, any>,
  selected: string[],
  config: AutoUpdateRunConfig,
  emit: (text: string) => void,
): Promise<HealthGateResult> {
  const expected = selected.filter((name) => !isOneShot(name, services[name] ?? {}));
  if (!expected.length) return { ok: true };
  const graceMs = Math.max(10, Math.min(600, config.healthGraceSeconds ?? 90)) * 1_000;
  const deadline = Date.now() + graceMs;
  let stableSince = 0;
  let lastRows: Record<string, any>[] = [];
  emit(`[cetus] Health gate: watching ${expected.join(", ")} for ${Math.round(graceMs / 1000)}s\n`);

  while (Date.now() < deadline) {
    const rows = await composePs(target.dir, target.projectName);
    lastRows = rows;
    const states = expected.map((name) => rows.find((row) => row.Service === name));
    const failed = states.find((row) => !row || ["exited", "dead"].includes(String(row.State ?? "").toLowerCase()));
    if (failed) {
      emit(`[cetus] Service failed health gate: ${failed?.Service ?? "unknown"}\n`);
      return { ok: false };
    }
    const unhealthy = states.find((row) => String(row?.Health ?? "").toLowerCase() === "unhealthy");
    if (unhealthy) {
      emit(`[cetus] Service reported unhealthy: ${unhealthy.Service}\n`);
      return { ok: false };
    }
    const starting = states.some((row) => String(row?.Health ?? "").toLowerCase() === "starting");
    const running = states.every((row) => String(row?.State ?? "").toLowerCase() === "running");
    if (running && !starting) {
      if (!stableSince) stableSince = Date.now();
      if (Date.now() - stableSince >= 5_000) {
        emit("[cetus] Health gate passed.\n");
        return { ok: true };
      }
    } else {
      stableSince = 0;
    }
    await sleep(2_000);
  }

  const seconds = Math.round(graceMs / 1000);
  const outcome = evaluateHealthTimeout(lastRows, expected);
  if (outcome.pass) {
    emit(`[cetus] Health gate passed with warning after ${seconds}s: health check still starting for ${outcome.starting.join(", ")}. Running and not unhealthy, so the gate accepts the update instead of rolling back.\n`);
    return { ok: true, starting: outcome.starting };
  }
  if (outcome.blockers.length) {
    emit(`[cetus] Health gate timed out after ${seconds}s. Not ready: ${outcome.blockers.join(", ")}.\n`);
  } else {
    emit(`[cetus] Health gate timed out after ${seconds}s. Services never stayed running for 5s.\n`);
  }
  return { ok: false };
}

async function rollback(
  target: AutoUpdateTarget,
  previousCompose: string,
  previousImages: Map<string, { imageRef: string; imageId: string }>,
  selected: string[],
  emit: (text: string) => void,
): Promise<AutoUpdateResult> {
  emit("[cetus] Rolling back to the previous compose file and image IDs.\n");
  atomicWrite(path.join(target.dir, target.composeFile), previousCompose);

  for (const [service, image] of previousImages) {
    if (!selected.includes(service)) continue;
    const tagged = await docker(["tag", image.imageId, image.imageRef], { timeoutMs: 15_000 });
    if (tagged.exitCode === 0) {
      emit(`[cetus] Restored ${image.imageRef} for ${service}.\n`);
    } else {
      emit(`[cetus] Could not restore ${image.imageRef}: ${tagged.stderr.trim()}\n`);
    }
  }

  const proc = Bun.spawn(["docker", "compose", "-p", target.projectName, "up", "-d", "--remove-orphans", "--force-recreate"], {
    cwd: target.dir,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const pump = async (stream: ReadableStream<Uint8Array>, prefix = "") => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      emit(prefix + decoder.decode(value, { stream: true }));
    }
  };
  await Promise.all([pump(proc.stdout), pump(proc.stderr, "[stderr] ")]);
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    emit("[cetus] Rollback failed.\n");
    return { status: "failed", message: "Update failed and rollback did not complete." };
  }
  emit("[cetus] Rollback completed. The previous compose file is running again.\n");
  return { status: "rolled-back", message: "Health gate failed. Rolled back to the previous compose and image IDs." };
}
