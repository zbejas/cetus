import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type {
  DockerContainer,
  DockerInfo,
  HostInventory,
  HostSummary,
  ServiceState,
  StackMetadata,
  StackStatus,
} from "@shared/types.ts";
import {
  docker,
  getDiskUsage,
  getDockerInfo,
  getStats,
  getSystemDf,
  invalidateInventoryCaches,
  listContainers,
  listImages,
  listNetworks,
  listVolumes,
  parsePublishedPorts,
  refreshStats,
  startStatsSampler,
} from "./lib/docker.ts";
import { runAutoUpdate } from "./lib/autoUpdateRunner.ts";
import { checkComposeUpdates, clearRemoteDigestCache } from "./lib/updateCheck.ts";
import { config } from "./config.ts";
import { getSelfContainerInfo, type SelfContainerInfo } from "./lib/selfContainer.ts";
import { buildCetusStackDescriptor } from "./lib/cetusWorker.ts";
import { mergeDockerConfig, readAmbientDockerConfig, writeDockerConfig } from "./lib/dockerConfig.ts";
import {
  buildSelfUpdateScript,
  removeSelfUpdateTag,
  selfUpdateBackupTag,
  startSelfUpdateHelper,
} from "./lib/selfUpdate.ts";
import { maintenanceArgs, parseMaintenanceInput } from "./lib/maintenance.ts";
import { pruneStackSnapshots } from "./lib/snapshots.ts";
import { safeStackName } from "./lib/stackNames.ts";
import { createSnapshotCoalescer } from "./lib/snapshotCoalescer.ts";
import { parseWorkerCadence } from "./lib/workerCadence.ts";

const managerUrl = process.env.CETUS_MANAGER_URL ?? "ws://127.0.0.1:3000/api/ws/worker";
const enrollToken = process.env.CETUS_ENROLL_TOKEN;

function resolveWorkerName() {
  const configured = process.env.CETUS_WORKER_NAME?.trim();
  if (configured && configured.length <= 80 && !/[\u0000-\u001f\u007f]/.test(configured)) {
    return configured;
  }
  return `worker-${crypto.randomUUID().slice(0, 6)}`;
}

let workerName = resolveWorkerName();
const stacksDir = path.resolve(process.env.CETUS_WORKER_STACKS_DIR ?? "/opt/stacks");
const dataDir = path.resolve(process.env.CETUS_WORKER_DATA_DIR ?? "./data-worker");
const trashDir = path.join(dataDir, "trash");
const dockerConfigDir = path.join(dataDir, "docker");
const credentialFile = path.join(dataDir, "worker.json");
const composeNames = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];

fs.mkdirSync(stacksDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(trashDir, { recursive: true });
fs.mkdirSync(dockerConfigDir, { recursive: true, mode: 0o700 });
process.env.DOCKER_CONFIG = dockerConfigDir;

const selfInfo: SelfContainerInfo | null = await getSelfContainerInfo();
const cetusStack = buildCetusStackDescriptor("worker", selfInfo);
const selfUpdateFile = path.join(dataDir, "self-update.json");
const cadence = parseWorkerCadence();
let latestRegistryAuth: { auths?: Record<string, unknown> } = { auths: {} };
await refreshStats();
startStatsSampler(cadence.statsMs, { refreshImmediately: false });
pruneWorkerSnapshots();
setInterval(pruneWorkerSnapshots, 6 * 60 * 60 * 1_000).unref?.();

interface PendingSelfUpdate {
  operationId: string;
  helperName: string;
  backupTag: string;
  statusFile: string;
  logFile: string;
  startedAt: number;
  deadline: number;
}

interface StoredCredential {
  hostId: string;
  secret: string;
}

function readCredential(): StoredCredential | null {
  try {
    return JSON.parse(fs.readFileSync(credentialFile, "utf8")) as StoredCredential;
  } catch {
    return null;
  }
}

function saveCredential(credential: StoredCredential) {
  fs.writeFileSync(credentialFile, JSON.stringify(credential, null, 2), { mode: 0o600 });
}

function findCompose(dir: string) {
  for (const name of composeNames) {
    if (fs.existsSync(path.join(dir, name))) return name;
  }
  return null;
}

function oneShot(name: string, service: Record<string, any>) {
  return service?.["x-cetus-one-shot"] === true || (name.startsWith("init") && service?.restart === "no");
}

function computeStatus(services: ServiceState[]): StackStatus {
  if (services.length === 0) return "created";
  const expected = services.filter((service) => !service.oneShot);
  const relevant = expected.length > 0 ? expected : services;
  const running = relevant.filter((service) => service.state === "running" || service.state === "restarting").length;
  const unhealthy = relevant.some((service) => (service.state === "running" || service.state === "restarting") && service.health === "unhealthy");
  if (running === relevant.length) return unhealthy ? "partial" : "running";
  if (running > 0) return "partial";
  if (relevant.every((service) => service.state === "exited" || service.state === "dead")) return "stopped";
  return "created";
}

function stateFromContainer(container: DockerContainer | undefined): ServiceState["state"] {
  if (!container) return "created";
  const state = container.state.toLowerCase();
  if (["running", "exited", "created", "paused", "restarting", "dead"].includes(state)) {
    return state as ServiceState["state"];
  }
  return "unknown";
}

function healthFromStatus(status: string): ServiceState["health"] {
  const lower = status.toLowerCase();
  if (lower.includes("(unhealthy)")) return "unhealthy";
  if (lower.includes("(healthy)")) return "healthy";
  if (lower.includes("(health: starting)") || lower.includes("(starting)")) return "starting";
  return "none";
}

async function scanStacks(containers: DockerContainer[]) {
  const stats = await getStats();
  const byProjectService = new Map<string, DockerContainer>();
  for (const container of containers) {
    if (!container.project || !container.service) continue;
    const key = `${container.project}\0${container.service}`;
    if (!byProjectService.has(key)) byProjectService.set(key, container);
  }
  const stacks = [];
  for (const entry of fs.readdirSync(stacksDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = path.join(stacksDir, entry.name);
    const composeFile = findCompose(dir);
    if (!composeFile) continue;
    const compose = fs.readFileSync(path.join(dir, composeFile), "utf8");
    let parsed: any = {};
    try { parsed = YAML.parse(compose) ?? {}; } catch { parsed = {}; }
    const metadata: StackMetadata = fs.existsSync(path.join(dir, "cetus.json"))
      ? JSON.parse(fs.readFileSync(path.join(dir, "cetus.json"), "utf8"))
      : {};
    const projectName = metadata.projectName ?? entry.name;
    const services: ServiceState[] = Object.entries(parsed.services ?? {}).map(([name, definition]: [string, any]) => {
      const container = byProjectService.get(`${projectName}\0${name}`);
      const containerName = container?.names ?? "";
      const stat = stats.get(containerName);
      return {
        name,
        image: String(definition?.image ?? container?.image ?? "unknown"),
        state: stateFromContainer(container),
        health: container ? healthFromStatus(container.status) : "none",
        status: container ? container.status : "Not created",
        ports: parsePublishedPorts(container?.ports),
        containerId: container?.id || null,
        containerName: containerName || null,
        cpu: stat?.cpu ?? null,
        memoryUsed: stat?.memoryUsed ?? null,
        memoryLimit: stat?.memoryLimit ?? null,
        uptime: container?.runningFor || null,
        oneShot: oneShot(name, definition ?? {}),
      };
    });
    stacks.push({
      name: entry.name,
      dir,
      composeFile,
      projectName,
      status: computeStatus(services),
      displayName: metadata.displayName,
      description: metadata.description,
      tags: metadata.tags,
      metadata,
      compose,
      env: fs.existsSync(path.join(dir, ".env")) ? fs.readFileSync(path.join(dir, ".env"), "utf8") : "",
      services,
      profiles: [...new Set(Object.values(parsed.services ?? {}).flatMap((service: any) => service?.profiles ?? []).map(String))],
    });
  }
  return stacks;
}

async function buildInventory(
  stacks: Awaited<ReturnType<typeof scanStacks>>,
  info: DockerInfo | null,
  containers: DockerContainer[],
): Promise<HostInventory> {
  const [images, volumes, networks, df, disk, stats] = await Promise.all([
    listImages(),
    listVolumes(),
    listNetworks(),
    getSystemDf(),
    getDiskUsage(),
    getStats(),
  ]);
  let cpu = 0;
  let memoryUsed = 0;
  for (const sample of stats.values()) {
    cpu += sample.cpu;
    memoryUsed += sample.memoryUsed;
  }
  const host: HostSummary = {
    id: "worker",
    name: workerName,
    slug: workerName,
    kind: "worker",
    localAddress: config.localAddress,
    status: "online",
    cetusVersion: config.version,
    workerUpdateAvailable: false,
    workerUpdateSupported: Boolean(selfInfo),
    groupId: null,
    groupName: null,
    groupColor: null,
    dockerVersion: info?.serverVersion ?? null,
    os: info?.os ?? null,
    arch: info?.architecture ?? null,
    cpus: info?.cpus ?? null,
    memory: info?.memory ?? null,
    lastSeenAt: new Date().toISOString(),
    stackCount: stacks.length,
    runningStacks: stacks.filter((stack) => stack.status === "running").length,
    containerCount: containers.length,
    imageCount: images.length,
    cpuUsage: info?.cpus ? Math.min(100, cpu / info.cpus) : null,
    memoryUsed,
    diskUsed: disk?.used ?? null,
    diskTotal: disk?.total ?? null,
  };
  return { host, info, containers, images, volumes, networks, df, disk };
}

let socket: WebSocket | null = null;
let enrolled = false;
let hostId: string | null = null;
let secret: string | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
const snapshotCache = new Map<string, { composeHash: string; envHash: string }>();
const reconnectDelayMs = 5_000;

function send(payload: Record<string, unknown>) {
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
    return true;
  }
  return false;
}

async function runSnapshot() {
  if (!enrolled) return;
  const [info, containers] = await Promise.all([getDockerInfo(), listContainers(true)]);
  const stacks = await scanStacks(containers);
  const inventory = await buildInventory(stacks, info, containers);
  const payloadStacks = stacks.map((stack) => {
    const composeHash = hashText(stack.compose);
    const envHash = hashText(stack.env);
    const cached = snapshotCache.get(stack.name);
    const changed = !cached || cached.composeHash !== composeHash || cached.envHash !== envHash;
    const { compose, env, ...rest } = stack;
    return {
      ...rest,
      composeHash,
      envHash,
      ...(changed ? { compose, env } : {}),
    };
  });
  const sent = send({
    type: "snapshot",
    name: workerName,
    info: {
      dockerVersion: info?.serverVersion ?? null,
      os: info?.os ?? null,
      arch: info?.architecture ?? null,
      cpus: info?.cpus ?? null,
      memory: info?.memory ?? null,
      cetusVersion: config.version,
      selfUpdateSupported: Boolean(selfInfo),
      localAddress: config.localAddress,
      cetusStack,
    },
    stacks: payloadStacks,
    inventory,
  });
  if (sent) {
    const names = new Set(payloadStacks.map((stack) => stack.name));
    for (const name of snapshotCache.keys()) {
      if (!names.has(name)) snapshotCache.delete(name);
    }
    for (const stack of payloadStacks) {
      snapshotCache.set(stack.name, {
        composeHash: stack.composeHash,
        envHash: stack.envHash,
      });
    }
  }
}

const snapshotCoalescer = createSnapshotCoalescer(runSnapshot, (error) => {
  console.error("[cetus-worker] snapshot failed", error);
});

function sendSnapshot() {
  return snapshotCoalescer.trigger();
}

async function runCompose(projectName: string, stackName: string, operationId: string, args: string[]) {
  const dir = path.join(stacksDir, stackName);
  const proc = Bun.spawn(["docker", "compose", "-p", projectName, ...args], {
    cwd: dir,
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
      send({ type: "operation.output", operationId, text: prefix + decoder.decode(value, { stream: true }) });
    }
  };
  await Promise.all([pump(proc.stdout), pump(proc.stderr, "[stderr] ")]);
  return proc.exited;
}

function snapshotStackFiles(stackName: string) {
  const dir = path.join(stacksDir, stackName);
  const composeFile = findCompose(dir);
  if (!composeFile) return;
  const snapshotDir = path.join(dir, ".cetus", "snapshots");
  fs.mkdirSync(snapshotDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  fs.copyFileSync(
    path.join(dir, composeFile),
    path.join(snapshotDir, `${stamp}-${composeFile}`),
  );
}

function snapshotKeepLimit() {
  const value = Number(process.env.CETUS_SNAPSHOT_KEEP ?? 20) || 20;
  return Math.max(1, Math.min(200, Math.floor(value)));
}

function pruneWorkerSnapshots() {
  let removed = 0;
  try {
    const keep = snapshotKeepLimit();
    for (const entry of fs.readdirSync(stacksDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      try {
        removed += pruneStackSnapshots(path.join(stacksDir, entry.name), keep).length;
      } catch (error) {
        console.error(`[cetus-worker] snapshot pruning failed for ${entry.name}`, error);
      }
    }
  } catch (error) {
    console.error("[cetus-worker] snapshot pruning failed", error);
  }
  if (removed > 0) console.log(`[cetus-worker] pruned ${removed} old snapshot files`);
}

function moveStackToTrash(stackName: string) {
  const source = path.join(stacksDir, stackName);
  const target = path.join(trashDir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${stackName}`);
  try {
    fs.renameSync(source, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    fs.cpSync(source, target, { recursive: true, preserveTimestamps: true });
    fs.rmSync(source, { recursive: true, force: true });
  }
  return target;
}

async function handleCommand(message: any) {
  const operationId = String(message.operationId);
  const stackName = String(message.stackName);
  const projectName = String(message.projectName ?? message.stackName);
  const appendLog = (text: string) => send({ type: "operation.output", operationId, text });
  try {
    if (!safeStackName(stackName)) {
      throw new Error("Stack name is not valid.");
    }
    const args = Array.isArray(message.args) ? message.args.map(String) : [];
    if (message.action === "delete") snapshotStackFiles(stackName);
    appendLog(`[cetus] $ docker compose -p ${projectName} ${args.join(" ")}\n`);
    let exitCode = await runCompose(projectName, stackName, operationId, args);
    if (exitCode === 0 && Array.isArray(message.argsAfter) && message.argsAfter.length > 0) {
      appendLog(`[cetus] $ docker compose -p ${projectName} ${message.argsAfter.join(" ")}\n`);
      exitCode = await runCompose(projectName, stackName, operationId, message.argsAfter.map(String));
    }
    if (exitCode === 0 && message.action === "delete") {
      const target = moveStackToTrash(stackName);
      appendLog(`\n[cetus] Moved stack to ${target}\n`);
    }
    if (exitCode === 0) invalidateInventoryCaches();
    send({
      type: "operation.finished",
      operationId,
      status: exitCode === 0 ? "success" : "failed",
      exitCode,
      deployed: message.action === "deploy" || message.action === "update" || message.action === "start",
    });
    await sendSnapshot();
  } catch (error) {
    appendLog(`[cetus] ${error instanceof Error ? error.message : String(error)}\n`);
    send({ type: "operation.finished", operationId, status: "failed", exitCode: 1 });
  }
}

async function handleContainerAction(message: any) {
  const requestId = String(message.requestId);
  const containerId = String(message.containerId ?? "");
  const action = String(message.action ?? "");
  const allowed = new Set(["start", "stop", "restart", "pause", "unpause", "remove"]);
  try {
    if (!containerId || !allowed.has(action)) {
      throw new Error("Unsupported container action.");
    }
    const inspect = await docker([
      "inspect",
      "--format",
      "{{json .Config.Labels}}",
      containerId,
    ], { timeoutMs: 15_000 });
    if (inspect.exitCode !== 0) throw new Error(inspect.stderr || "Container was not found.");
    let labels: Record<string, string> = {};
    try {
      labels = JSON.parse(inspect.stdout.trim() || "{}");
    } catch {
      labels = {};
    }
    if (!labels["com.docker.compose.project"]) {
      send({
        type: "container.actioned",
        requestId,
        error: "Standalone containers outside Compose stacks are read-only.",
        code: "unmanaged",
      });
      return;
    }
    const result = await docker(action === "remove" ? ["rm", "-f", containerId] : [action, containerId], {
      timeoutMs: 45_000,
    });
    if (result.exitCode !== 0) throw new Error(result.stderr || "Docker action failed.");
    invalidateInventoryCaches();
    await sendSnapshot();
    send({
      type: "container.actioned",
      requestId,
      output: `${result.stdout}${result.stderr}`,
    });
  } catch (error) {
    send({
      type: "container.actioned",
      requestId,
      error: error instanceof Error ? error.message : "Container action failed.",
      code: "action_failed",
    });
  }
}

async function handleStackExec(message: any) {
  const requestId = String(message.requestId ?? "");
  try {
    if (!requestId) throw new Error("Request id is required.");
    const stackName = String(message.stackName ?? "");
    if (!safeStackName(stackName)) throw new Error("Stack name is not valid.");
    const service = String(message.service ?? "");
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(service)) throw new Error("Service name is not valid.");
    const command = typeof message.command === "string" ? message.command : String(message.command ?? "");
    if (!command) throw new Error("Command is required.");
    if (command.length > 4_000) throw new Error("Command is too long.");
    const dir = path.join(stacksDir, stackName);
    if (!dir.startsWith(`${stacksDir}${path.sep}`)) throw new Error("Stack path is outside the stacks directory.");
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error("Stack directory was not found.");
    const projectName = String(message.projectName ?? stackName);
    const result = await docker([
      "compose",
      "-p",
      projectName,
      "exec",
      "-T",
      service,
      "sh",
      "-lc",
      command,
    ], { cwd: dir, timeoutMs: 60_000 });
    send({
      type: "stack.exec.result",
      requestId,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
    });
  } catch (error) {
    send({
      type: "stack.exec.result",
      requestId,
      error: error instanceof Error ? error.message : "Stack exec failed.",
      code: "exec_failed",
    });
  }
}

async function handleMaintenance(message: any) {
  const requestId = String(message.requestId);
  try {
    const spec = parseMaintenanceInput({
      resource: message.resource,
      action: message.action,
      target: typeof message.target === "string" ? message.target : undefined,
      all: typeof message.all === "boolean" ? message.all : undefined,
      volumes: typeof message.volumes === "boolean" ? message.volumes : undefined,
    });
    const result = await docker(maintenanceArgs(spec), { timeoutMs: 3 * 60_000 });
    if (result.exitCode !== 0) throw new Error(result.stderr || result.stdout || "Docker maintenance failed.");
    invalidateInventoryCaches();
    await sendSnapshot();
    send({
      type: "maintenance.result",
      requestId,
      output: `${result.stdout}${result.stderr}`,
    });
  } catch (error) {
    send({
      type: "maintenance.result",
      requestId,
      error: error instanceof Error ? error.message : "Docker maintenance failed.",
    });
  }
}

function hashText(text: string) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function atomicWrite(file: string, content: string) {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temp, content);
  fs.renameSync(temp, file);
}

function handleComposeWrite(message: any) {
  const requestId = String(message.requestId);
  try {
    const stackName = String(message.stackName ?? "");
    if (!safeStackName(stackName)) {
      throw new Error("Stack name is not valid.");
    }
    const dir = path.join(stacksDir, stackName);
    if (!dir.startsWith(`${stacksDir}${path.sep}`)) {
      throw new Error("Stack path is outside the stacks directory.");
    }
    fs.mkdirSync(dir, { recursive: true });
    const composeFile = findCompose(dir) ?? "compose.yaml";
    const composePath = path.join(dir, composeFile);
    const envPath = path.join(dir, ".env");
    const currentCompose = fs.existsSync(composePath) ? fs.readFileSync(composePath, "utf8") : "";
    const currentEnv = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";

    if (message.baseHash && hashText(currentCompose) !== String(message.baseHash)) {
      send({
        type: "compose.written",
        requestId,
        error: "The compose file changed on disk. Review the difference and save again.",
        code: "conflict",
      });
      return;
    }

    const nextCompose = message.compose !== undefined ? String(message.compose) : currentCompose;
    const nextEnv = message.env !== undefined ? String(message.env) : currentEnv;

    if (message.compose !== undefined) {
      let parsed: any;
      try {
        parsed = YAML.parse(nextCompose);
      } catch {
        throw new Error("Compose is not valid YAML.");
      }
      if (!parsed || typeof parsed !== "object" || !parsed.services || typeof parsed.services !== "object") {
        throw new Error("Compose must define services.");
      }
      const snapshotDir = path.join(dir, ".cetus", "snapshots");
      fs.mkdirSync(snapshotDir, { recursive: true });
      if (fs.existsSync(composePath)) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        fs.writeFileSync(path.join(snapshotDir, `${stamp}-${composeFile}`), currentCompose);
      }
      atomicWrite(composePath, nextCompose);
    }

    if (message.env !== undefined) {
      atomicWrite(envPath, nextEnv);
    }

    send({
      type: "compose.written",
      requestId,
      compose: nextCompose,
      env: nextEnv,
      composeHash: hashText(nextCompose),
      envHash: hashText(nextEnv),
    });
    void sendSnapshot();
  } catch (error) {
    send({
      type: "compose.written",
      requestId,
      error: error instanceof Error ? error.message : "Compose write failed.",
      code: "write_failed",
    });
  }
}

function applyRegistryAuth(message: any) {
  try {
    latestRegistryAuth = message.config && typeof message.config === "object"
      ? message.config as { auths?: Record<string, unknown> }
      : { auths: {} };
    refreshRegistryAuth();
    clearRemoteDigestCache();
  } catch (error) {
    console.error("[cetus-worker] could not apply registry credentials", error);
  }
}

function refreshRegistryAuth() {
  writeDockerConfig(
    dockerConfigDir,
    mergeDockerConfig(readAmbientDockerConfig(dockerConfigDir), latestRegistryAuth),
  );
}

function handleMetadataWrite(message: any) {
  const requestId = String(message.requestId);
  try {
    const stackName = String(message.stackName ?? "");
    if (!safeStackName(stackName)) {
      throw new Error("Stack name is not valid.");
    }
    const dir = path.join(stacksDir, stackName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "cetus.json"), `${JSON.stringify(message.metadata ?? {}, null, 2)}\n`);
    send({ type: "metadata.written", requestId });
    void sendSnapshot();
  } catch (error) {
    send({
      type: "metadata.written",
      requestId,
      error: error instanceof Error ? error.message : "Metadata write failed",
    });
  }
}

async function handleUpdateCheck(message: any) {
  const requestId = String(message.requestId);
  refreshRegistryAuth();
  try {
    const results = [];
    for (const entry of message.stacks ?? []) {
      const name = String(entry.name);
      if (!safeStackName(name)) throw new Error("Stack name is not valid.");
      const result = await checkComposeUpdates({
        dir: path.join(stacksDir, name),
        projectName: String(entry.projectName ?? name),
        composeFile: String(entry.composeFile ?? "compose.yaml"),
      });
      results.push({ stackName: name, result });
    }
    send({ type: "update-check.result", requestId, results });
  } catch (error) {
    send({
      type: "update-check.result",
      requestId,
      error: error instanceof Error ? error.message : "Update check failed.",
    });
  }
}

async function handleAutoUpdateCommand(message: any) {
  const operationId = String(message.operationId);
  const stackName = String(message.stackName);
  const projectName = String(message.projectName ?? stackName);
  refreshRegistryAuth();
  try {
    if (!safeStackName(stackName)) throw new Error("Stack name is not valid.");
    const dir = path.join(stacksDir, stackName);
    const result = await runAutoUpdate(
      {
        dir,
        projectName,
        composeFile: String(message.composeFile ?? "compose.yaml"),
      },
      message.config ?? {},
      (text) => send({ type: "operation.output", operationId, text }),
    );
    if (result.status === "success") invalidateInventoryCaches();
    send({
      type: "operation.finished",
      operationId,
      status: result.status === "success" || result.status === "skipped" ? "success" : "failed",
      exitCode: result.status === "success" || result.status === "skipped" ? 0 : 1,
      deployed: result.status === "success",
      autoUpdateStatus: result.status,
      rateLimited: result.rateLimited === true,
      rateLimitedRegistries: result.rateLimitedRegistries,
      retryAfterSeconds: result.retryAfterSeconds ?? null,
    });
    await sendSnapshot();
  } catch (error) {
    send({ type: "operation.output", operationId, text: `[cetus] ${error instanceof Error ? error.message : String(error)}\n` });
    send({ type: "operation.finished", operationId, status: "failed", exitCode: 1, autoUpdateStatus: "failed" });
  }
}

function readPendingSelfUpdate(): PendingSelfUpdate | null {
  try {
    return JSON.parse(fs.readFileSync(selfUpdateFile, "utf8")) as PendingSelfUpdate;
  } catch {
    return null;
  }
}

function writePendingSelfUpdate(pending: PendingSelfUpdate) {
  const temp = `${selfUpdateFile}.tmp-${process.pid}`;
  fs.writeFileSync(temp, `${JSON.stringify(pending, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, selfUpdateFile);
}

function clearPendingSelfUpdate(pending: PendingSelfUpdate) {
  removeSelfUpdateTag(pending.backupTag);
  fs.rmSync(selfUpdateFile, { force: true });
  fs.rmSync(pending.statusFile, { force: true });
  fs.rmSync(pending.logFile, { force: true });
}

function finishWorkerSelfUpdate(pending: PendingSelfUpdate, status: "success" | "failed", exitCode: number) {
  if (socket?.readyState !== WebSocket.OPEN || !enrolled) return false;
  try {
    const log = fs.existsSync(pending.logFile) ? fs.readFileSync(pending.logFile, "utf8") : "";
    if (log) {
      send({
        type: "operation.output",
        operationId: pending.operationId,
        text: log.length > 300_000 ? log.slice(log.length - 300_000) : log,
      });
    }
  } catch {
    // The status is still useful even when the helper log is unavailable.
  }
  send({
    type: "operation.finished",
    operationId: pending.operationId,
    status,
    exitCode,
    deployed: status === "success",
    autoUpdateStatus: status,
  });
  clearPendingSelfUpdate(pending);
  if (status === "success") invalidateInventoryCaches();
  void sendSnapshot();
  return true;
}

async function reconcileWorkerSelfUpdate() {
  const pending = readPendingSelfUpdate();
  if (!pending) return;
  while (Date.now() < pending.deadline) {
    if (fs.existsSync(pending.statusFile)) {
      let result: { status?: string; exitCode?: number } = {};
      try {
        result = JSON.parse(fs.readFileSync(pending.statusFile, "utf8"));
      } catch {
        result = {};
      }
      if (result.status === "success" || result.status === "failed") {
        finishWorkerSelfUpdate(
          pending,
          result.status === "success" ? "success" : "failed",
          typeof result.exitCode === "number" ? result.exitCode : result.status === "success" ? 0 : 1,
        );
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  finishWorkerSelfUpdate(pending, "failed", 1);
}

function handleWorkerSelfUpdate(message: any) {
  const operationId = String(message.operationId ?? "");
  const stackName = String(message.stackName ?? "");
  const projectName = String(message.projectName ?? stackName);
  const composeFile = String(message.composeFile ?? "compose.yaml");
  if (!operationId || !stackName || !selfInfo) {
    send({ type: "operation.finished", operationId, status: "failed", exitCode: 1, autoUpdateStatus: "failed" });
    return;
  }
  if (!safeStackName(stackName)) {
    send({ type: "operation.output", operationId, text: "[cetus] Stack name is not valid.\n" });
    send({ type: "operation.finished", operationId, status: "failed", exitCode: 1, autoUpdateStatus: "failed" });
    return;
  }
  const existing = readPendingSelfUpdate();
  if (existing) {
    send({ type: "operation.output", operationId, text: "[cetus] Another worker self-update is already in progress.\n" });
    send({ type: "operation.finished", operationId, status: "failed", exitCode: 1, autoUpdateStatus: "failed" });
    return;
  }
  const dir = path.join(stacksDir, stackName);
  if (!fs.existsSync(path.join(dir, composeFile))) {
    send({ type: "operation.output", operationId, text: `[cetus] Worker compose file is missing: ${dir}/${composeFile}\n` });
    send({ type: "operation.finished", operationId, status: "failed", exitCode: 1, autoUpdateStatus: "failed" });
    return;
  }

  const healthGraceSeconds = Math.max(10, Math.min(600, Number(message.config?.healthGraceSeconds ?? 90) || 90));
  const statusFile = path.join(dataDir, `self-update-${operationId}.json`);
  const logFile = path.join(dataDir, `self-update-${operationId}.log`);
  const helperName = `cetus-worker-self-update-${operationId}`;
  const backupTag = selfUpdateBackupTag(operationId);
  const pending: PendingSelfUpdate = {
    operationId,
    helperName,
    backupTag,
    statusFile,
    logFile,
    startedAt: Date.now(),
    deadline: Date.now() + (healthGraceSeconds + 180) * 1_000,
  };
  writePendingSelfUpdate(pending);

  const composeEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key, value]) => key.startsWith("CETUS_") && value !== undefined) as Array<[string, string]>,
  );
  const result = startSelfUpdateHelper({
    helperName,
    containerId: selfInfo.containerId,
    imageRef: selfInfo.imageRef,
    dockerConfig: dockerConfigDir,
    env: composeEnv,
    script: buildSelfUpdateScript({
      operationId,
      containerId: selfInfo.containerId,
      dir,
      projectName,
      serviceName: selfInfo.service,
      imageRef: selfInfo.imageRef,
      backupTag,
      statusFile,
      logFile,
      services: Array.isArray(message.config?.services) ? message.config.services.map(String) : undefined,
      healthGraceSeconds,
    }),
  });

  if (!result.ok) {
    send({ type: "operation.output", operationId, text: `[cetus] Worker self-update helper failed to start: ${result.error}\n` });
    send({ type: "operation.finished", operationId, status: "failed", exitCode: 1, autoUpdateStatus: "failed" });
    clearPendingSelfUpdate(pending);
    return;
  }
  send({
    type: "operation.output",
    operationId,
    text: "[cetus] Worker update continues in a detached helper container. The worker will reconnect when the new container is healthy.\n",
  });
  void reconcileWorkerSelfUpdate();
}

async function handleLogsRequest(message: any) {
  try {
    const tail = String(message.tail ?? 200);
    const timestampArgs = message.timestamps ? ["--timestamps"] : [];
    if (message.containerId) {
      const result = await docker(["logs", "--tail", tail, ...timestampArgs, String(message.containerId)], { timeoutMs: 15_000 });
      send({ type: "logs.response", requestId: message.requestId, text: `${result.stdout}${result.stderr}` });
      return;
    }
    const stackName = String(message.stackName ?? "");
    if (!safeStackName(stackName)) throw new Error("Stack name is not valid.");
    const dir = path.join(stacksDir, stackName);
    const result = await docker(["compose", "-p", String(message.projectName ?? stackName), "logs", "--no-color", "--tail", tail, ...timestampArgs], {
      cwd: dir,
      timeoutMs: 15_000,
    });
    send({ type: "logs.response", requestId: message.requestId, text: `${result.stdout}${result.stderr}` });
  } catch (error) {
    send({ type: "logs.response", requestId: message.requestId, error: error instanceof Error ? error.message : "Log request failed" });
  }
}

const logStreams = new Map<string, ReturnType<typeof Bun.spawn>>();

function stopLogStream(requestId: string) {
  const proc = logStreams.get(requestId);
  if (!proc) return;
  logStreams.delete(requestId);
  try { proc.kill(); } catch { /* already gone */ }
}

function startLogStream(requestId: string, proc: ReturnType<typeof Bun.spawn>, kind: "container" | "stack") {
  logStreams.set(requestId, proc);

  const pump = async (stream: ReadableStream<Uint8Array>) => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.length) {
        send({ type: `${kind}.logs.chunk`, requestId, text: decoder.decode(value, { stream: true }) });
      }
    }
  };

  Promise.all([
    pump(proc.stdout as ReadableStream<Uint8Array>),
    pump(proc.stderr as ReadableStream<Uint8Array>),
  ])
    .then(() => {
      logStreams.delete(requestId);
      send({ type: `${kind}.logs.end`, requestId });
    })
    .catch((error) => {
      logStreams.delete(requestId);
      send({
        type: `${kind}.logs.error`,
        requestId,
        error: error instanceof Error ? error.message : `${kind === "stack" ? "Stack" : "Container"} log stream failed`,
      });
    });
}

function handleContainerLogStart(message: any) {
  const requestId = String(message.requestId);
  if (!requestId || logStreams.has(requestId)) return;
  const containerId = String(message.containerId ?? "");
  if (!containerId) {
    send({ type: "container.logs.end", requestId });
    return;
  }
  const tail = String(Math.max(0, Math.min(Number(message.tail ?? 500), 5_000)));
  const timestampArgs = message.timestamps === false ? [] : ["--timestamps"];
  const proc = Bun.spawn(["docker", "logs", "-f", "--tail", tail, ...timestampArgs, containerId], {
    stdout: "pipe",
    stderr: "pipe",
  });
  startLogStream(requestId, proc, "container");
}

function handleStackLogStart(message: any) {
  const requestId = String(message.requestId);
  if (!requestId || logStreams.has(requestId)) return;
  const stackName = String(message.stackName ?? "");
  if (!safeStackName(stackName)) {
    send({ type: "stack.logs.error", requestId, error: "Stack name is not valid." });
    return;
  }
  const projectName = String(message.projectName ?? stackName);
  const tail = String(Math.max(0, Math.min(Number(message.tail ?? 500), 5_000)));
  const timestampArgs = message.timestamps === false ? [] : ["--timestamps"];
  const proc = Bun.spawn([
    "docker",
    "compose",
    "-p",
    projectName,
    "logs",
    "-f",
    "--tail",
    tail,
    "--no-color",
    ...timestampArgs,
  ], {
    cwd: path.join(stacksDir, stackName),
    stdout: "pipe",
    stderr: "pipe",
  });
  startLogStream(requestId, proc, "stack");
}

function stopAllLogStreams() {
  for (const requestId of [...logStreams.keys()]) stopLogStream(requestId);
}

function connect() {
  const stored = readCredential();
  if (stored) {
    hostId = stored.hostId;
    secret = stored.secret;
  }

  console.log(`[cetus-worker] connecting to ${managerUrl}`);
  const ws = new WebSocket(managerUrl);
  socket = ws;

  ws.addEventListener("open", () => {
    snapshotCache.clear();
    console.log(`[cetus-worker] connected to ${managerUrl}`);
    send({
      type: "hello",
      token: hostId && secret ? undefined : enrollToken,
      hostId,
      secret,
      name: workerName,
      info: {
        localAddress: config.localAddress,
        cetusVersion: config.version,
        selfUpdateSupported: Boolean(selfInfo),
        cetusStack,
      },
    });
  });

  ws.addEventListener("message", (event) => {
    let message: any;
    try { message = JSON.parse(String(event.data)); } catch { return; }
    if (message.type === "enrolled") {
      enrolled = true;
      hostId = message.hostId;
      const enrolledName = typeof message.name === "string" ? message.name.trim() : "";
      if (enrolledName) workerName = enrolledName;
      if (message.secret) {
        secret = message.secret;
        saveCredential({ hostId: message.hostId, secret: message.secret });
      }
      console.log(`[cetus-worker] enrolled as ${message.hostId}`);
      void sendSnapshot();
      void reconcileWorkerSelfUpdate();
      return;
    }
    if (message.type === "command") {
      void handleCommand(message);
      return;
    }
    if (message.type === "auto-update") {
      void handleAutoUpdateCommand(message);
      return;
    }
    if (message.type === "compose.write") {
      handleComposeWrite(message);
      return;
    }
    if (message.type === "container.action") {
      void handleContainerAction(message);
      return;
    }
    if (message.type === "stack.exec") {
      void handleStackExec(message);
      return;
    }
    if (message.type === "maintenance") {
      void handleMaintenance(message);
      return;
    }
    if (message.type === "registry.auth") {
      applyRegistryAuth(message);
      return;
    }
    if (message.type === "worker.self-update") {
      handleWorkerSelfUpdate(message);
      return;
    }
    if (message.type === "metadata.write") {
      handleMetadataWrite(message);
      return;
    }
    if (message.type === "update-check") {
      void handleUpdateCheck(message);
      return;
    }
    if (message.type === "logs.request") {
      void handleLogsRequest(message);
      return;
    }
    if (message.type === "container.logs.start") {
      handleContainerLogStart(message);
      return;
    }
    if (message.type === "container.logs.stop") {
      stopLogStream(String(message.requestId));
      return;
    }
    if (message.type === "stack.logs.start") {
      handleStackLogStart(message);
      return;
    }
    if (message.type === "stack.logs.stop") {
      stopLogStream(String(message.requestId));
      return;
    }
    if (message.type === "snapshot.request") {
      void sendSnapshot();
      return;
    }
    if (message.type === "error") {
      console.error("[cetus-worker] manager error:", message.message);
    }
  });

  ws.addEventListener("close", (event) => {
    enrolled = false;
    snapshotCache.clear();
    stopAllLogStreams();
    const reason = event.reason ? ` reason=${event.reason}` : "";
    console.log(`[cetus-worker] disconnected code=${event.code}${reason}; reconnecting in ${reconnectDelayMs / 1_000}s`);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, reconnectDelayMs);
  });

  ws.addEventListener("error", (error) => {
    console.error("[cetus-worker] socket error", error);
  });
}

setInterval(() => {
  if (enrolled) {
    send({ type: "heartbeat" });
    void sendSnapshot();
  }
}, cadence.snapshotMs);

connect();
