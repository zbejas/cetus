import { getSelfContainerInfo, type SelfContainerInfo } from "./selfContainer.ts";
import { LOCAL_HOST_ID } from "./hosts.ts";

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
  selfInfo = await getSelfContainerInfo();
  return selfInfo;
}

export function getSelfInfo() {
  return selfInfo;
}

export function isSelfUpdateTarget(row: { hostId: string; projectName: string }) {
  return row.hostId === LOCAL_HOST_ID && Boolean(selfInfo && selfInfo.project === row.projectName);
}

export function isCetusLifecycleTarget(row: { hostId: string; projectName: string }) {
  if (row.hostId !== LOCAL_HOST_ID) return false;
  const configured = process.env.CETUS_SELF_PROJECT?.trim();
  if (configured) return configured === row.projectName;
  if (selfInfo) return selfInfo.project === row.projectName;
  // In production, an unknown manager identity must fail closed: a lifecycle
  // task that touches the manager would kill the scheduler. Development hosts
  // do not run Cetus inside the managed stack, so they stay usable.
  return process.env.NODE_ENV === "production";
}
