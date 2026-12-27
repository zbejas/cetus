import { getSelfContainerInfo, type SelfContainerInfo } from "./selfContainer.ts";
import { LOCAL_HOST_ID } from "./hosts.ts";
import {
  buildCetusStackDescriptor,
  isCetusRoleStack,
  isCetusWorkerStack,
  normalizeCetusPath,
  type CetusRole,
  type CetusStackDescriptor,
} from "./cetusWorker.ts";

export type { SelfContainerInfo } from "./selfContainer.ts";

let selfInfo: SelfContainerInfo | null = null;
let initialized = false;
let lastAttempt = 0;

export async function initializeSelfInfo() {
  if (selfInfo) return selfInfo;
  const now = Date.now();
  if (initialized && now - lastAttempt < 60_000) return null;
  initialized = true;
  lastAttempt = now;
  const info = await getSelfContainerInfo();
  selfInfo = info ? { ...info, role: "manager" } : null;
  return selfInfo;
}

export function getSelfInfo() {
  return selfInfo;
}

export function getManagerCetusStackDescriptor(): CetusStackDescriptor {
  const configured = process.env.CETUS_SELF_PROJECT?.trim();
  const self = selfInfo;
  const descriptor = buildCetusStackDescriptor("manager", self);
  return {
    ...descriptor,
    projectName: configured || descriptor.projectName,
  };
}

export function isSelfUpdateTarget(row: {
  hostId: string;
  projectName: string;
  cetusRole?: CetusRole | null;
  dir?: string | null;
}) {
  if (row.hostId !== LOCAL_HOST_ID) return false;
  if (row.cetusRole === "worker") return false;
  if (row.cetusRole === "manager") return true;
  const descriptor = getManagerCetusStackDescriptor();
  if (descriptor.projectName && descriptor.projectName === row.projectName) return true;
  const workingDir = normalizeCetusPath(descriptor.workingDir);
  const stackDir = normalizeCetusPath(row.dir);
  if (workingDir && stackDir && workingDir === stackDir) return true;
  return Boolean(selfInfo && selfInfo.project === row.projectName);
}

export function isCetusLifecycleTarget(row: {
  hostId: string;
  projectName: string;
  cetusRole?: CetusRole | null;
  dir?: string | null;
}) {
  if (row.cetusRole === "manager" || row.cetusRole === "worker") return true;
  if (row.hostId !== LOCAL_HOST_ID) return false;
  const configured = process.env.CETUS_SELF_PROJECT?.trim();
  if (configured && configured === row.projectName) return true;
  if (selfInfo) {
    if (selfInfo.project === row.projectName) return true;
    const workingDir = normalizeCetusPath(selfInfo.workingDir);
    const stackDir = normalizeCetusPath(row.dir);
    if (workingDir && stackDir && workingDir === stackDir) return true;
  }
  if (configured || selfInfo) return false;
  // In production, an unknown manager identity must fail closed: a lifecycle
  // task that touches the manager would kill the scheduler. Development hosts
  // do not run Cetus inside the managed stack, so they stay usable.
  return process.env.NODE_ENV === "production";
}

export function isCetusLifecycleStack(row: {
  hostId: string;
  name?: string;
  projectName: string;
  cetusRole?: CetusRole | null;
  dir?: string | null;
}) {
  if (isCetusRoleStack(row) || isCetusLifecycleTarget(row)) return true;
  if (row.name !== undefined && isCetusWorkerStack({
    name: row.name,
    projectName: row.projectName,
    cetusRole: row.cetusRole,
  })) {
    return true;
  }
  return false;
}
