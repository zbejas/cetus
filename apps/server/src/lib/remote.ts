import type { HostInventory, MaintenanceInput, ServiceState, StackMetadata, StackStatus } from "@shared/types.ts";
import { ApiError } from "./errors.ts";

export interface RemoteStackSnapshot {
  name: string;
  dir: string;
  composeFile: string;
  projectName: string;
  status: StackStatus;
  displayName?: string;
  description?: string;
  tags?: string[];
  metadata?: StackMetadata;
  compose: string;
  env: string;
  services: ServiceState[];
  profiles: string[];
}

export interface RemoteHostSnapshot {
  hostId: string;
  name: string;
  info: {
    dockerVersion: string | null;
    os: string | null;
    arch: string | null;
    cpus: number | null;
    memory: number | null;
    localAddress?: string | null;
  };
  stacks: RemoteStackSnapshot[];
  inventory: HostInventory | null;
  lastSeen: number;
  ws: any;
}

const workers = new Map<string, RemoteHostSnapshot>();
const pendingWorkers = new Map<string, any>();
const logRequests = new Map<string, { resolve: (text: string) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
const metadataRequests = new Map<string, {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}>();

export interface ComposeWriteResult {
  compose?: string;
  env?: string;
  composeHash?: string;
  envHash?: string;
}

const composeRequests = new Map<string, {
  resolve: (result: ComposeWriteResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}>();
const updateCheckRequests = new Map<string, {
  resolve: (results: Record<string, unknown>[]) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}>();

const containerActionRequests = new Map<string, {
  resolve: (output: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}>();

const maintenanceRequests = new Map<string, {
  resolve: (output: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}>();

export interface RemoteStackExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

const stackExecRequests = new Map<string, {
  hostId: string;
  resolve: (result: RemoteStackExecResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}>();

export interface RemoteLogStream {
  hostId: string;
  push: (text: string) => void;
  close: () => void;
  fail: (message: string) => void;
}

const remoteLogStreams = new Map<string, RemoteLogStream>();
const remoteStackLogStreams = new Map<string, RemoteLogStream>();

export function registerRemoteLogStream(requestId: string, stream: RemoteLogStream) {
  remoteLogStreams.set(requestId, stream);
}

export function registerRemoteStackLogStream(requestId: string, stream: RemoteLogStream) {
  remoteStackLogStreams.set(requestId, stream);
}

export function removeRemoteLogStream(requestId: string) {
  remoteLogStreams.delete(requestId);
}

export function pushRemoteLogChunk(requestId: string, text: string) {
  remoteLogStreams.get(requestId)?.push(text);
}

export function endRemoteLogStream(requestId: string) {
  const stream = remoteLogStreams.get(requestId);
  if (!stream) return;
  remoteLogStreams.delete(requestId);
  stream.close();
}

export function failRemoteLogStream(requestId: string, message: string) {
  const stream = remoteLogStreams.get(requestId);
  if (!stream) return;
  remoteLogStreams.delete(requestId);
  stream.fail(message);
}

export function failRemoteLogStreamsForHost(hostId: string, message: string) {
  for (const [requestId, stream] of remoteLogStreams) {
    if (stream.hostId !== hostId) continue;
    remoteLogStreams.delete(requestId);
    stream.fail(message);
  }
  for (const [requestId, stream] of remoteStackLogStreams) {
    if (stream.hostId !== hostId) continue;
    remoteStackLogStreams.delete(requestId);
    stream.fail(message);
  }
}

export function removeRemoteStackLogStream(requestId: string) {
  remoteStackLogStreams.delete(requestId);
}

export function pushRemoteStackLogChunk(requestId: string, text: string) {
  remoteStackLogStreams.get(requestId)?.push(text);
}

export function endRemoteStackLogStream(requestId: string) {
  const stream = remoteStackLogStreams.get(requestId);
  if (!stream) return;
  remoteStackLogStreams.delete(requestId);
  stream.close();
}

export function failRemoteStackLogStream(requestId: string, message: string) {
  const stream = remoteStackLogStreams.get(requestId);
  if (!stream) return;
  remoteStackLogStreams.delete(requestId);
  stream.fail(message);
}

export function addPendingWorker(id: string, ws: any) {
  pendingWorkers.set(id, ws);
}

export function getPendingWorker(id: string) {
  return pendingWorkers.get(id) ?? null;
}

export function removePendingWorker(id: string) {
  pendingWorkers.delete(id);
}

export function registerWorker(snapshot: RemoteHostSnapshot) {
  workers.set(snapshot.hostId, snapshot);
}

export function unregisterWorker(hostId: string) {
  workers.delete(hostId);
}

export function getRemoteHost(hostId: string) {
  return workers.get(hostId) ?? null;
}

export function getRemoteStack(hostId: string, name: string) {
  return workers.get(hostId)?.stacks.find((stack) => stack.name === name) ?? null;
}

export function getRemoteInventory(hostId: string) {
  return workers.get(hostId)?.inventory ?? null;
}

export function listRemoteHosts() {
  return [...workers.values()];
}

export function sendToWorker(hostId: string, payload: Record<string, unknown>) {
  const worker = workers.get(hostId);
  if (!worker?.ws) return false;
  try {
    worker.ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export function requestWorkerLogs(
  hostId: string,
  stackName: string,
  tail = 200,
  projectName = stackName,
  timestamps = false,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      logRequests.delete(requestId);
      reject(new Error("Worker did not answer the log request in time."));
    }, 15_000);
    logRequests.set(requestId, { resolve, reject, timer });
    const sent = sendToWorker(hostId, { type: "logs.request", requestId, stackName, projectName, tail, timestamps });
    if (!sent) {
      clearTimeout(timer);
      logRequests.delete(requestId);
      reject(new Error("Worker is not connected."));
    }
  });
}

export function requestWorkerContainerLogs(
  hostId: string,
  containerId: string,
  tail = 200,
  timestamps = false,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      logRequests.delete(requestId);
      reject(new Error("Worker did not answer the log request in time."));
    }, 15_000);
    logRequests.set(requestId, { resolve, reject, timer });
    const sent = sendToWorker(hostId, { type: "logs.request", requestId, containerId, tail, timestamps });
    if (!sent) {
      clearTimeout(timer);
      logRequests.delete(requestId);
      reject(new Error("Worker is not connected."));
    }
  });
}

export function requestWorkerMetadataWrite(
  hostId: string,
  stackName: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      metadataRequests.delete(requestId);
      reject(new Error("Worker did not acknowledge the metadata write in time."));
    }, 10_000);
    metadataRequests.set(requestId, { resolve, reject, timer });
    const sent = sendToWorker(hostId, { type: "metadata.write", requestId, stackName, metadata });
    if (!sent) {
      clearTimeout(timer);
      metadataRequests.delete(requestId);
      reject(new Error("Worker is not connected."));
    }
  });
}

export function requestWorkerComposeWrite(
  hostId: string,
  stackName: string,
  input: { compose?: string; env?: string; baseHash?: string },
): Promise<ComposeWriteResult> {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      composeRequests.delete(requestId);
      reject(new Error("Worker did not acknowledge the compose write in time."));
    }, 20_000);
    composeRequests.set(requestId, { resolve, reject, timer });
    const sent = sendToWorker(hostId, { type: "compose.write", requestId, stackName, ...input });
    if (!sent) {
      clearTimeout(timer);
      composeRequests.delete(requestId);
      reject(new Error("Worker is not connected."));
    }
  });
}

export function requestWorkerContainerAction(
  hostId: string,
  containerId: string,
  action: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      containerActionRequests.delete(requestId);
      reject(new Error("Worker did not acknowledge the container action in time."));
    }, 45_000);
    containerActionRequests.set(requestId, { resolve, reject, timer });
    const sent = sendToWorker(hostId, { type: "container.action", requestId, containerId, action });
    if (!sent) {
      clearTimeout(timer);
      containerActionRequests.delete(requestId);
      reject(new Error("Worker is not connected."));
    }
  });
}

export function resolveContainerAction(
  requestId: string,
  output: string | null,
  error: string | null,
  code: string | null,
) {
  const request = containerActionRequests.get(requestId);
  if (!request) return;
  clearTimeout(request.timer);
  containerActionRequests.delete(requestId);
  if (error) {
    request.reject(new ApiError(
      code === "unmanaged" ? 422 : 500,
      code ?? "remote_container_failed",
      error,
    ));
    return;
  }
  request.resolve(output ?? "");
}

export function requestWorkerStackExec(
  hostId: string,
  input: { stackName: string; projectName: string; service: string; command: string },
): Promise<RemoteStackExecResult> {
  return new Promise((resolve, reject) => {
    if (!workers.get(hostId)?.ws) {
      reject(new ApiError(503, "worker_offline", "The worker for this host is not connected."));
      return;
    }
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      stackExecRequests.delete(requestId);
      reject(new ApiError(504, "remote_exec_timeout", "Worker did not finish the exec command in time."));
    }, 70_000);
    stackExecRequests.set(requestId, { hostId, resolve, reject, timer });
    const sent = sendToWorker(hostId, {
      type: "stack.exec",
      requestId,
      stackName: input.stackName,
      projectName: input.projectName,
      service: input.service,
      command: input.command,
    });
    if (!sent) {
      clearTimeout(timer);
      stackExecRequests.delete(requestId);
      reject(new ApiError(503, "worker_offline", "The worker for this host is not connected."));
    }
  });
}

export function resolveStackExec(
  requestId: string,
  result: RemoteStackExecResult | null,
  error: string | null,
  code: string | null,
) {
  const request = stackExecRequests.get(requestId);
  if (!request) return;
  clearTimeout(request.timer);
  stackExecRequests.delete(requestId);
  if (error || !result) {
    request.reject(new ApiError(500, code ?? "remote_exec_failed", error ?? "Worker stack exec failed."));
    return;
  }
  request.resolve(result);
}

export function failRemoteExecsForHost(hostId: string, message: string) {
  for (const [requestId, request] of stackExecRequests) {
    if (request.hostId !== hostId) continue;
    clearTimeout(request.timer);
    stackExecRequests.delete(requestId);
    request.reject(new ApiError(503, "worker_offline", message));
  }
}

export function requestWorkerMaintenance(hostId: string, spec: MaintenanceInput): Promise<string> {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      maintenanceRequests.delete(requestId);
      reject(new Error("Worker did not finish Docker maintenance in time."));
    }, 4 * 60_000);
    maintenanceRequests.set(requestId, { resolve, reject, timer });
    const sent = sendToWorker(hostId, { type: "maintenance", requestId, ...spec });
    if (!sent) {
      clearTimeout(timer);
      maintenanceRequests.delete(requestId);
      reject(new Error("Worker is not connected."));
    }
  });
}

export function resolveMaintenance(requestId: string, output: string | null, error: string | null) {
  const request = maintenanceRequests.get(requestId);
  if (!request) return;
  clearTimeout(request.timer);
  maintenanceRequests.delete(requestId);
  if (error) {
    request.reject(new ApiError(500, "remote_maintenance_failed", error));
    return;
  }
  request.resolve(output ?? "");
}

export function requestWorkerUpdateCheck(
  hostId: string,
  stacks: { name: string; composeFile: string; projectName: string }[],
): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      updateCheckRequests.delete(requestId);
      reject(new Error("Worker did not return update check results in time."));
    }, 5 * 60_000);
    updateCheckRequests.set(requestId, { resolve, reject, timer });
    const sent = sendToWorker(hostId, { type: "update-check", requestId, stacks });
    if (!sent) {
      clearTimeout(timer);
      updateCheckRequests.delete(requestId);
      reject(new Error("Worker is not connected."));
    }
  });
}

export function resolveUpdateCheck(requestId: string, results: Record<string, unknown>[] | null, error: string | null) {
  const request = updateCheckRequests.get(requestId);
  if (!request) return;
  clearTimeout(request.timer);
  updateCheckRequests.delete(requestId);
  if (error || !results) request.reject(new Error(error ?? "Worker update check failed."));
  else request.resolve(results);
}

export function resolveMetadataWrite(requestId: string, error: string | null) {
  const request = metadataRequests.get(requestId);
  if (!request) return;
  clearTimeout(request.timer);
  metadataRequests.delete(requestId);
  if (error) request.reject(new Error(error));
  else request.resolve();
}

export function resolveComposeWrite(
  requestId: string,
  result: ComposeWriteResult | null,
  error: string | null,
  code: string | null,
) {
  const request = composeRequests.get(requestId);
  if (!request) return;
  clearTimeout(request.timer);
  composeRequests.delete(requestId);
  if (error || !result) {
    request.reject(new ApiError(
      code === "conflict" ? 409 : 500,
      code ?? "remote_write_failed",
      error ?? "Worker compose write failed.",
    ));
    return;
  }
  request.resolve(result);
}

export function updateRemoteStackMetadata(hostId: string, stackName: string, metadata: StackMetadata) {
  const stack = workers.get(hostId)?.stacks.find((entry) => entry.name === stackName);
  if (stack) stack.metadata = metadata;
}

export function updateRemoteStackFiles(hostId: string, stackName: string, result: ComposeWriteResult) {
  const stack = workers.get(hostId)?.stacks.find((entry) => entry.name === stackName);
  if (!stack) return;
  if (result.compose !== undefined) stack.compose = result.compose;
  if (result.env !== undefined) stack.env = result.env;
}

export function resolveLogResponse(requestId: string, text: string) {
  const request = logRequests.get(requestId);
  if (!request) return;
  clearTimeout(request.timer);
  logRequests.delete(requestId);
  request.resolve(text);
}

export function rejectLogResponse(requestId: string, error: string) {
  const request = logRequests.get(requestId);
  if (!request) return;
  clearTimeout(request.timer);
  logRequests.delete(requestId);
  request.reject(new Error(error));
}
