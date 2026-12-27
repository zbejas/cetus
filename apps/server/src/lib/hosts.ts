import { eq, sql } from "drizzle-orm";
import { db } from "../db/index.ts";
import * as schema from "../db/schema.ts";
import {
  getDiskUsage,
  getDockerInfo,
  getStats,
  getSystemDf,
  listContainers,
  listImages,
  listNetworks,
  listVolumes,
} from "./docker.ts";
import type { DockerContainer, HostInventory, HostSummary } from "@shared/types.ts";
import { config } from "../config.ts";
import { getRemoteHost, getRemoteInventory } from "./remote.ts";
import type { CetusStackDescriptor } from "./cetusWorker.ts";
import { ApiError } from "./errors.ts";

export const LOCAL_HOST_ID = "host-local";

const HOST_NAME_MAX_LENGTH = 80;
const HOST_NAME_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function normalizeHostName(value: unknown): string {
  if (typeof value !== "string") {
    throw new ApiError(422, "host_name_invalid", "Host name is required.");
  }
  const name = value.trim();
  if (name.length < 1) {
    throw new ApiError(422, "host_name_invalid", "Host name is required.");
  }
  if (name.length > HOST_NAME_MAX_LENGTH) {
    throw new ApiError(422, "host_name_invalid", "Host name must be between 1 and 80 characters.");
  }
  if (HOST_NAME_CONTROL_CHARS.test(name)) {
    throw new ApiError(422, "host_name_invalid", "Host name cannot contain control characters or newlines.");
  }
  return name;
}

export function hostNameOrNull(value: unknown): string | null {
  try {
    return normalizeHostName(value);
  } catch {
    return null;
  }
}

export function resolveEnrollmentHostName(tokenName: unknown, helloName: unknown): string {
  return hostNameOrNull(tokenName) ?? hostNameOrNull(helloName) ?? "worker";
}

type HostRow = typeof schema.host.$inferSelect;

function hostInfo(row: HostRow): Record<string, unknown> {
  try {
    return row.info ? JSON.parse(row.info) as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export function workerSelfUpdateSupported(hostId: string) {
  const row = getHostRow(hostId);
  if (!row || row.kind !== "worker") return false;
  return hostInfo(row).selfUpdateSupported === true;
}

export function compareVersions(left: string, right: string) {
  const parts = (value: string) => value.replace(/^v/i, "").split(/[.+-]/).slice(0, 3).map((part) => Number.parseInt(part, 10) || 0);
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < 3; index += 1) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) - (b[index] ?? 0);
  }
  return 0;
}

export function hostGroupFields(groupId: string | null | undefined): {
  groupId: string | null;
  groupName: string | null;
  groupColor: string | null;
} {
  if (!groupId) return { groupId: null, groupName: null, groupColor: null };
  const group = db.select().from(schema.hostGroup).where(eq(schema.hostGroup.id, groupId)).get();
  if (!group) return { groupId: null, groupName: null, groupColor: null };
  return { groupId: group.id, groupName: group.name, groupColor: group.color };
}

export function hostRowToSummary(row: HostRow, counts?: {
  stacks?: number;
  running?: number;
  containers?: number;
  images?: number;
  cpuUsage?: number | null;
  memoryUsed?: number | null;
  diskUsed?: number | null;
  diskTotal?: number | null;
}): HostSummary {
  const info = hostInfo(row);
  const group = hostGroupFields(row.groupId);
  const cetusVersion = row.kind === "local"
    ? config.version
    : typeof info.cetusVersion === "string" ? info.cetusVersion : null;
  const workerUpdateSupported = row.kind === "worker" && info.selfUpdateSupported === true;
  const workerUpdateAvailable = row.kind === "worker"
    && Boolean(cetusVersion)
    && compareVersions(cetusVersion!, config.version) < 0;
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    kind: row.kind,
    ...group,
    localAddress: typeof info.localAddress === "string" ? info.localAddress : null,
    status: row.status,
    cetusVersion,
    workerUpdateAvailable,
    workerUpdateSupported,
    dockerVersion: row.dockerVersion,
    os: row.os,
    arch: row.arch,
    cpus: row.cpus,
    memory: row.memory,
    lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
    stackCount: counts?.stacks ?? 0,
    runningStacks: counts?.running ?? 0,
    containerCount: counts?.containers ?? 0,
    imageCount: counts?.images ?? 0,
    cpuUsage: counts?.cpuUsage ?? null,
    memoryUsed: counts?.memoryUsed ?? null,
    diskUsed: counts?.diskUsed ?? null,
    diskTotal: counts?.diskTotal ?? null,
  };
}

async function localMetrics() {
  const [stats, disk] = await Promise.all([getStats(), getDiskUsage()]);
  let cpu = 0;
  let memoryUsed = 0;
  for (const sample of stats.values()) {
    cpu += sample.cpu;
    memoryUsed += sample.memoryUsed;
  }
  return {
    cpuUsage: cpu,
    memoryUsed,
    diskUsed: disk?.used ?? null,
    diskTotal: disk?.total ?? null,
  };
}

export async function ensureLocalHost(cetusStack?: CetusStackDescriptor | null): Promise<HostRow> {
  const info = await getDockerInfo();
  config.dockerDetected = Boolean(info);
  const now = new Date();
  const values = {
    kind: "local" as const,
    status: (info ? "online" : "offline") as "online" | "offline",
    dockerVersion: info?.serverVersion ?? null,
    os: info?.os ?? null,
    arch: info?.architecture ?? null,
    cpus: info?.cpus ?? null,
    memory: info?.memory ?? null,
    info: JSON.stringify({
      ...(info ?? {}),
      cetusVersion: config.version,
      selfUpdateSupported: false,
      localAddress: config.localAddress,
      ...(cetusStack ? { cetusStack } : {}),
    }),
    lastSeenAt: now,
  };

  const existing = db.select().from(schema.host).where(eq(schema.host.id, LOCAL_HOST_ID)).get();
  if (existing) {
    db.update(schema.host).set(values).where(eq(schema.host.id, LOCAL_HOST_ID)).run();
    return { ...existing, ...values };
  }

  db.insert(schema.host).values({
    id: LOCAL_HOST_ID,
    name: "core",
    slug: "core",
    ...values,
    labels: "{}",
    createdAt: now,
  }).run();

  return db.select().from(schema.host).where(eq(schema.host.id, LOCAL_HOST_ID)).get()!;
}

export function getHostRow(id: string): HostRow | null {
  return db.select().from(schema.host).where(eq(schema.host.id, id)).get() ?? null;
}

export async function renameHost(hostId: string, name: unknown): Promise<HostSummary> {
  const row = getHostRow(hostId);
  if (!row) throw new ApiError(404, "host_not_found", "Host not found.");
  const nextName = normalizeHostName(name);
  if (nextName !== row.name) {
    db.update(schema.host).set({ name: nextName }).where(eq(schema.host.id, hostId)).run();
  }
  const summary = await getHostSummary(hostId);
  if (!summary) throw new ApiError(404, "host_not_found", "Host not found.");
  return summary;
}

export function listHostRows(): HostRow[] {
  return db.select().from(schema.host).all();
}

export function getHostCounts(hostId: string) {
  const stackCount = Number(
    db.select({ count: sql<number>`count(*)` }).from(schema.stack).where(eq(schema.stack.hostId, hostId)).get()?.count ?? 0,
  );
  const running = Number(
    db.select({ count: sql<number>`count(*)` }).from(schema.stack)
      .where(sql`${schema.stack.hostId} = ${hostId} AND ${schema.stack.status} = 'running'`)
      .get()?.count ?? 0,
  );
  return { stacks: stackCount, running };
}

export async function listHosts(): Promise<HostSummary[]> {
  const rows = listHostRows();
  const containers = await listContainers();
  const images = await listImages();
  const metrics = rows.some((row) => row.kind === "local") ? await localMetrics() : null;
  return rows.map((row) => {
    const counts = getHostCounts(row.id);
    const isLocal = row.kind === "local";
    const cpuCount = row.cpus ?? 1;
    const remote = !isLocal ? getRemoteHost(row.id) : null;
    return hostRowToSummary(row, {
      ...counts,
      containers: isLocal ? containers.length : remote?.inventory?.containers.length ?? 0,
      images: isLocal ? images.length : remote?.inventory?.images.length ?? 0,
      cpuUsage: isLocal && metrics ? Math.min(100, metrics.cpuUsage / cpuCount) : remote?.inventory?.host.cpuUsage ?? null,
      memoryUsed: isLocal ? metrics?.memoryUsed ?? null : remote?.inventory?.host.memoryUsed ?? null,
      diskUsed: isLocal ? metrics?.diskUsed ?? null : remote?.inventory?.host.diskUsed ?? null,
      diskTotal: isLocal ? metrics?.diskTotal ?? null : remote?.inventory?.host.diskTotal ?? null,
    });
  });
}

export async function getHostSummary(id: string): Promise<HostSummary | null> {
  const row = getHostRow(id);
  if (!row) return null;
  const counts = getHostCounts(id);
  if (row.kind === "local") {
    const [containers, images, metrics] = await Promise.all([listContainers(), listImages(), localMetrics()]);
    return hostRowToSummary(row, {
      ...counts,
      containers: containers.length,
      images: images.length,
      cpuUsage: Math.min(100, metrics.cpuUsage / (row.cpus ?? 1)),
      memoryUsed: metrics.memoryUsed,
      diskUsed: metrics.diskUsed,
      diskTotal: metrics.diskTotal,
    });
  }
  const remote = getRemoteHost(id);
  return hostRowToSummary(row, {
    ...counts,
    containers: remote?.inventory?.containers.length ?? 0,
    images: remote?.inventory?.images.length ?? 0,
    cpuUsage: remote?.inventory?.host.cpuUsage ?? null,
    memoryUsed: remote?.inventory?.host.memoryUsed ?? null,
    diskUsed: remote?.inventory?.host.diskUsed ?? null,
    diskTotal: remote?.inventory?.host.diskTotal ?? null,
  });
}

function stackIdByProject(hostId: string) {
  const rows = db.select({ id: schema.stack.id, projectName: schema.stack.projectName })
    .from(schema.stack)
    .where(eq(schema.stack.hostId, hostId))
    .all();
  return new Map(rows.map((row) => [row.projectName, row.id]));
}

function withStackIds(containers: DockerContainer[], hostId: string) {
  const stacks = stackIdByProject(hostId);
  return containers.map((container) => ({
    ...container,
    stackId: container.project ? stacks.get(container.project) ?? null : null,
  }));
}

export async function getHostInventory(id: string): Promise<HostInventory | null> {
  const row = getHostRow(id);
  if (!row) return null;
  const summary = await getHostSummary(id);
  if (!summary) return null;

  if (row.kind !== "local") {
    const remote = getRemoteInventory(row.id);
    if (!remote) {
      return {
        host: summary,
        info: null,
        containers: [],
        images: [],
        volumes: [],
        networks: [],
        df: [],
        disk: null,
      };
    }
    return { ...remote, host: summary, containers: withStackIds(remote.containers, row.id) };
  }

  const [info, containers, images, volumes, networks, df, disk] = await Promise.all([
    getDockerInfo(),
    listContainers(),
    listImages(),
    listVolumes(),
    listNetworks(),
    getSystemDf(),
    getDiskUsage(),
  ]);

  return { host: summary, info, containers: withStackIds(containers, row.id), images, volumes, networks, df, disk };
}
