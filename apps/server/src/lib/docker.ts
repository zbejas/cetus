import type {
  DockerContainer,
  DockerDfRow,
  DockerImage,
  DockerInfo,
  DockerNetwork,
  DockerVolume,
} from "@shared/types.ts";

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export async function runCommand(
  args: string[],
  options: { cwd?: string; timeoutMs?: number; env?: Record<string, string> } = {},
): Promise<CommandResult> {
  const proc = Bun.spawn(args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, options.timeoutMs ?? 20_000);

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);

  if (timedOut) {
    return {
      stdout,
      stderr: `${stderr}\nCommand timed out after ${options.timeoutMs ?? 20_000}ms`,
      exitCode: exitCode || 124,
    };
  }

  return { stdout, stderr, exitCode };
}

export async function docker(args: string[], options: { cwd?: string; timeoutMs?: number } = {}) {
  return runCommand(["docker", ...args], options);
}

export function parseJsonLines<T = Record<string, unknown>>(text: string): T[] {
  const rows: T[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        rows.push(...parsed);
      } else {
        rows.push(parsed);
      }
    } catch {
      // ignore non-JSON compose warnings
    }
  }
  return rows;
}

export function parseJsonArray<T = Record<string, unknown>>(text: string): T[] {
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return parseJsonLines<T>(text);
  }
}

export function parseLabels(value: string | null | undefined): Record<string, string> {
  if (!value) return {};
  const result: Record<string, string> = {};
  for (const part of value.split(",")) {
    const index = part.indexOf("=");
    if (index > 0) result[part.slice(0, index)] = part.slice(index + 1);
  }
  return result;
}

type InventoryDockerRunner = (
  args: string[],
  options?: { cwd?: string; timeoutMs?: number },
) => Promise<CommandResult>;

type InventoryLocalRunner = (
  args: string[],
  options?: { timeoutMs?: number },
) => Promise<CommandResult>;

export interface InventoryCacheTtls {
  dockerInfoMs: number;
  imagesMs: number;
  volumesMs: number;
  networksMs: number;
  systemDfMs: number;
  diskUsageMs: number;
  containersMs: number;
}

export const INVENTORY_CACHE_TTLS: InventoryCacheTtls = {
  dockerInfoMs: 5 * 60_000,
  imagesMs: 60_000,
  volumesMs: 60_000,
  networksMs: 60_000,
  systemDfMs: 5 * 60_000,
  diskUsageMs: 60_000,
  containersMs: 1_500,
};

export interface InventoryCaches {
  getDockerInfo(): Promise<DockerInfo | null>;
  listImages(): Promise<DockerImage[]>;
  listVolumes(): Promise<DockerVolume[]>;
  listNetworks(): Promise<DockerNetwork[]>;
  getSystemDf(): Promise<DockerDfRow[]>;
  getDiskUsage(): Promise<{ used: number; total: number; available: number } | null>;
  listContainers(force?: boolean): Promise<DockerContainer[]>;
  invalidateContainerCache(): void;
  invalidateInventoryCaches(): void;
}

function parseDf(output: string) {
  const line = output.trim().split("\n").at(-1);
  if (!line) return null;
  const parts = line.split(/\s+/);
  if (parts.length < 4) return null;
  return {
    total: Number(parts[1]) * 1024,
    used: Number(parts[2]) * 1024,
    available: Number(parts[3]) * 1024,
  };
}

function createTtlCache<T>(
  loader: () => Promise<T>,
  options: { ttlMs: number; now: () => number; isCacheable?: (value: T) => boolean },
) {
  const isCacheable = options.isCacheable ?? (() => true);
  let cached: { at: number; value: T } | null = null;
  let inflight: Promise<T> | null = null;
  let inflightToken: object | null = null;
  let generation = 0;

  async function get(): Promise<T> {
    if (cached && options.now() - cached.at < options.ttlMs) return cached.value;
    if (inflight) return inflight;
    const startedGeneration = generation;
    const token = {};
    let promise: Promise<T>;
    try {
      promise = Promise.resolve(loader())
        .then((value) => {
          if (isCacheable(value) && startedGeneration === generation) {
            cached = { at: options.now(), value };
          }
          return value;
        })
        .finally(() => {
          if (inflightToken === token) {
            inflight = null;
            inflightToken = null;
          }
        });
    } catch (error) {
      return Promise.reject(error);
    }
    inflight = promise;
    inflightToken = token;
    return promise;
  }

  function invalidate() {
    generation += 1;
    cached = null;
    inflight = null;
    inflightToken = null;
  }

  return { get, invalidate };
}

export function createInventoryCaches(
  runDocker: InventoryDockerRunner,
  runLocal: InventoryLocalRunner,
  options: { now?: () => number; ttlMs?: Partial<InventoryCacheTtls> } = {},
): InventoryCaches {
  const now = options.now ?? Date.now;
  const ttls = { ...INVENTORY_CACHE_TTLS, ...options.ttlMs };

  const dockerInfoCache = createTtlCache<DockerInfo | null>(async () => {
    const [result, versionResult] = await Promise.all([
      runDocker(["info", "--format", "{{json .}}"], { timeoutMs: 15_000 }),
      runDocker(["version", "--format", "{{.Server.APIVersion}}"], { timeoutMs: 10_000 }),
    ]);
    if (result.exitCode !== 0) return null;
    try {
      const raw = JSON.parse(result.stdout);
      return {
        serverVersion: raw.ServerVersion ?? "unknown",
        apiVersion: versionResult.stdout.trim() || raw.APIVersion || "unknown",
        os: raw.OperatingSystem ?? "unknown",
        kernel: raw.KernelVersion ?? "unknown",
        architecture: raw.Architecture ?? "unknown",
        cpus: raw.NCPU ?? 0,
        memory: raw.MemTotal ?? 0,
        dockerRootDir: raw.DockerRootDir ?? "",
        driver: raw.Driver ?? "",
        containers: raw.Containers ?? 0,
        containersRunning: raw.ContainersRunning ?? 0,
        containersPaused: raw.ContainersPaused ?? 0,
        containersStopped: raw.ContainersStopped ?? 0,
        images: raw.Images ?? 0,
        warnings: raw.Warnings ?? null,
      };
    } catch {
      return null;
    }
  }, { ttlMs: ttls.dockerInfoMs, now, isCacheable: (value) => value !== null });

  const imagesCache = createTtlCache<DockerImage[] | null>(async () => {
    const [tagged, dangling] = await Promise.all([
      runDocker(["images", "--format", "{{json .}}"], { timeoutMs: 15_000 }),
      runDocker(["images", "--filter", "dangling=true", "--format", "{{json .}}"], { timeoutMs: 15_000 }),
    ]);
    if (tagged.exitCode !== 0) return null;
    const rows = [
      ...parseJsonLines<Record<string, any>>(tagged.stdout),
      ...(dangling.exitCode === 0 ? parseJsonLines<Record<string, any>>(dangling.stdout) : []),
    ];
    const seen = new Set<string>();
    return rows
      .map((row) => ({
        repository: row.Repository ?? "",
        tag: row.Tag ?? "",
        id: row.ID ?? "",
        digest: row.Digest && row.Digest !== "<none>" ? row.Digest : null,
        size: row.Size ?? "",
        createdSince: row.CreatedSince ?? "",
        createdAt: row.CreatedAt ?? "",
      }))
      .filter((row) => {
        const key = `${row.repository}:${row.tag}:${row.id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  }, { ttlMs: ttls.imagesMs, now, isCacheable: (value) => value !== null });

  const volumesCache = createTtlCache<DockerVolume[] | null>(async () => {
    const result = await runDocker(["volume", "ls", "--format", "{{json .}}"], { timeoutMs: 15_000 });
    if (result.exitCode !== 0) return null;
    return parseJsonLines<Record<string, any>>(result.stdout).map((row) => ({
      name: row.Name ?? "",
      driver: row.Driver ?? "",
      mountpoint: row.Mountpoint ?? "",
      scope: row.Scope ?? "",
      createdAt: row.CreatedAt ?? "",
    }));
  }, { ttlMs: ttls.volumesMs, now, isCacheable: (value) => value !== null });

  const networksCache = createTtlCache<DockerNetwork[] | null>(async () => {
    const result = await runDocker(["network", "ls", "--format", "{{json .}}"], { timeoutMs: 15_000 });
    if (result.exitCode !== 0) return null;
    return parseJsonLines<Record<string, any>>(result.stdout).map((row) => ({
      id: row.ID ?? "",
      name: row.Name ?? "",
      driver: row.Driver ?? "",
      scope: row.Scope ?? "",
      ipv6: String(row.IPv6) === "true",
      internal: String(row.Internal) === "true",
      createdAt: row.CreatedAt ?? "",
    }));
  }, { ttlMs: ttls.networksMs, now, isCacheable: (value) => value !== null });

  const systemDfCache = createTtlCache<DockerDfRow[] | null>(async () => {
    const result = await runDocker(["system", "df", "--format", "{{json .}}"], { timeoutMs: 20_000 });
    if (result.exitCode !== 0) return null;
    return parseJsonLines<Record<string, any>>(result.stdout).map((row) => ({
      type: row.Type ?? "",
      totalCount: String(row.TotalCount ?? "0"),
      active: String(row.Active ?? "0"),
      size: row.Size ?? "",
      reclaimable: row.Reclaimable ?? "",
    }));
  }, { ttlMs: ttls.systemDfMs, now, isCacheable: (value) => value !== null });

  const diskUsageCache = createTtlCache<{ used: number; total: number; available: number } | null>(async () => {
    const result = await runLocal(["df", "-Pk", "/var/lib/docker"], { timeoutMs: 5_000 });
    if (result.exitCode !== 0) {
      const fallback = await runLocal(["df", "-Pk", "/"], { timeoutMs: 5_000 });
      if (fallback.exitCode !== 0) return null;
      return parseDf(fallback.stdout);
    }
    return parseDf(result.stdout);
  }, { ttlMs: ttls.diskUsageMs, now, isCacheable: (value) => value !== null });

  let containersCache: { at: number; value: DockerContainer[] } | null = null;
  let containersInflight: Promise<DockerContainer[]> | null = null;
  let containersInflightToken: object | null = null;
  let containersGeneration = 0;

  async function loadContainers(): Promise<DockerContainer[] | null> {
    const result = await runDocker(["ps", "-a", "--no-trunc", "--format", "{{json .}}"], { timeoutMs: 15_000 });
    if (result.exitCode !== 0) return null;
    return parseJsonLines<Record<string, any>>(result.stdout).map((row) => {
      const labels = parseLabels(row.Labels);
      return {
        id: row.ID ?? "",
        names: row.Names ?? "",
        image: row.Image ?? "",
        state: row.State ?? "unknown",
        status: row.Status ?? "",
        ports: row.Ports ?? "",
        createdAt: row.CreatedAt ?? "",
        runningFor: row.RunningFor ?? "",
        labels,
        project: labels["com.docker.compose.project"] ?? null,
        service: labels["com.docker.compose.service"] ?? null,
        unmanaged: !labels["com.docker.compose.project"],
      };
    });
  }

  function listContainers(force = false): Promise<DockerContainer[]> {
    if (!force) {
      if (containersCache && now() - containersCache.at < ttls.containersMs) {
        return Promise.resolve(containersCache.value);
      }
      if (containersInflight) return containersInflight;
    }
    const startedGeneration = containersGeneration;
    const token = {};
    let promise: Promise<DockerContainer[]>;
    try {
      promise = loadContainers()
        .then((value) => {
          const result = value ?? [];
          if (
            value !== null
            && startedGeneration === containersGeneration
            && containersInflightToken === token
          ) {
            containersCache = { at: now(), value: result };
          }
          return result;
        })
        .finally(() => {
          if (containersInflightToken === token) {
            containersInflight = null;
            containersInflightToken = null;
          }
        });
    } catch (error) {
      return Promise.reject(error);
    }
    containersInflight = promise;
    containersInflightToken = token;
    return promise;
  }

  function invalidateContainerCache() {
    containersGeneration += 1;
    containersCache = null;
    containersInflight = null;
    containersInflightToken = null;
  }

  return {
    getDockerInfo: () => dockerInfoCache.get(),
    listImages: async () => (await imagesCache.get()) ?? [],
    listVolumes: async () => (await volumesCache.get()) ?? [],
    listNetworks: async () => (await networksCache.get()) ?? [],
    getSystemDf: async () => (await systemDfCache.get()) ?? [],
    getDiskUsage: () => diskUsageCache.get(),
    listContainers,
    invalidateContainerCache,
    invalidateInventoryCaches() {
      invalidateContainerCache();
      dockerInfoCache.invalidate();
      imagesCache.invalidate();
      volumesCache.invalidate();
      networksCache.invalidate();
      systemDfCache.invalidate();
      diskUsageCache.invalidate();
    },
  };
}

const inventoryCaches = createInventoryCaches(docker, runCommand);

export function getDockerInfo(): Promise<DockerInfo | null> {
  return inventoryCaches.getDockerInfo();
}

export function invalidateContainerCache() {
  inventoryCaches.invalidateContainerCache();
}

export function invalidateInventoryCaches() {
  inventoryCaches.invalidateInventoryCaches();
}

export function listContainers(force = false): Promise<DockerContainer[]> {
  return inventoryCaches.listContainers(force);
}

export function listImages(): Promise<DockerImage[]> {
  return inventoryCaches.listImages();
}

export function listVolumes(): Promise<DockerVolume[]> {
  return inventoryCaches.listVolumes();
}

export function listNetworks(): Promise<DockerNetwork[]> {
  return inventoryCaches.listNetworks();
}

export function getSystemDf(): Promise<DockerDfRow[]> {
  return inventoryCaches.getSystemDf();
}

export function getDiskUsage(): Promise<{ used: number; total: number; available: number } | null> {
  return inventoryCaches.getDiskUsage();
}

type StatsMap = Map<string, { cpu: number; memoryUsed: number; memoryLimit: number }>;

let statsCache: { at: number; map: StatsMap } | null = null;
let statsRefresh: Promise<void> | null = null;
let statsTimer: ReturnType<typeof setInterval> | null = null;

export async function refreshStats(): Promise<void> {
  if (statsRefresh) return statsRefresh;
  statsRefresh = (async () => {
    try {
      const result = await docker(["stats", "--no-stream", "--format", "{{json .}}"], { timeoutMs: 15_000 });
      if (result.exitCode !== 0) return;
      const map: StatsMap = new Map();
      for (const row of parseJsonLines<Record<string, any>>(result.stdout)) {
        const name = row.Name ?? row.Container ?? "";
        if (!name) continue;
        const cpu = Number.parseFloat(String(row.CPUPerc ?? "0").replace("%", "")) || 0;
        const [usedRaw, limitRaw] = String(row.MemUsage ?? "0B / 0B").split(" / ");
        map.set(name, {
          cpu,
          memoryUsed: parseBytes(usedRaw),
          memoryLimit: parseBytes(limitRaw),
        });
      }
      statsCache = { at: Date.now(), map };
    } finally {
      statsRefresh = null;
    }
  })();
  return statsRefresh;
}

export function startStatsSampler(intervalMs = 30_000, options: { refreshImmediately?: boolean } = {}) {
  if (statsTimer) return;
  if (options.refreshImmediately !== false) void refreshStats();
  statsTimer = setInterval(() => {
    void refreshStats();
  }, intervalMs);
  statsTimer.unref?.();
}

export async function getStats(): Promise<StatsMap> {
  if (statsCache && Date.now() - statsCache.at < 45_000) return statsCache.map;
  void refreshStats();
  return statsCache?.map ?? new Map();
}

export function parsePublishedPorts(ports: string | null | undefined): {
  published: string;
  target: string;
  protocol: string;
  url?: string;
}[] {
  const result: { published: string; target: string; protocol: string; url?: string }[] = [];
  const seen = new Set<string>();
  for (const token of String(ports ?? "").split(",")) {
    const trimmed = token.trim();
    const match = trimmed.match(/(?:0\.0\.0\.0|127\.0\.0\.1|\[::\]|::)?:?(\d+)->(\d+)\/(tcp|udp)/);
    if (!match) continue;
    const key = `${match[1]}:${match[2]}/${match[3]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      published: match[1],
      target: match[2],
      protocol: match[3],
      url: `http://localhost:${match[1]}`,
    });
  }
  return result;
}

export function parseBytes(value: string | undefined): number {
  if (!value) return 0;
  const match = value.trim().match(/^([\d.]+)\s*([KMGTPE]?i?B)$/i);
  if (!match) return Number.parseFloat(value) || 0;
  const amount = Number.parseFloat(match[1]);
  const unit = match[2].toUpperCase();
  const powers: Record<string, number> = {
    B: 1,
    KB: 1000,
    KIB: 1024,
    MB: 1_000_000,
    MIB: 1024 ** 2,
    GB: 1_000_000_000,
    GIB: 1024 ** 3,
    TB: 1_000_000_000_000,
    TIB: 1024 ** 4,
  };
  return Math.round(amount * (powers[unit] ?? 1));
}

export async function composePs(cwd: string, project: string): Promise<Record<string, any>[]> {
  const result = await docker([
    "compose",
    "-p",
    project,
    "ps",
    "--all",
    "--format",
    "json",
  ], { cwd, timeoutMs: 20_000 });
  if (result.exitCode !== 0) return [];
  return parseJsonArray<Record<string, any>>(result.stdout);
}

export async function composeLogs(cwd: string, project: string, tail = 200, timestamps = false): Promise<string> {
  const result = await docker([
    "compose",
    "-p",
    project,
    "logs",
    "--no-color",
    "--tail",
    String(tail),
    ...(timestamps ? ["--timestamps"] : []),
  ], { cwd, timeoutMs: 20_000 });
  return `${result.stdout}${result.stderr}`;
}

export async function composeLs(): Promise<Record<string, any>[]> {
  const result = await docker(["compose", "ls", "--all", "--format", "json"], { timeoutMs: 15_000 });
  if (result.exitCode !== 0) return [];
  return parseJsonArray<Record<string, any>>(result.stdout);
}

export async function findContainerId(project: string, service: string): Promise<string | null> {
  const result = await docker([
    "ps",
    "-a",
    "--filter",
    `label=com.docker.compose.project=${project}`,
    "--filter",
    `label=com.docker.compose.service=${service}`,
    "--format",
    "{{.ID}}",
  ], { timeoutMs: 10_000 });
  if (result.exitCode !== 0) return null;
  return result.stdout.trim().split("\n").filter(Boolean)[0] ?? null;
}
