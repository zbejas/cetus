import { afterEach, describe, expect, test } from "bun:test";
import { ApiError } from "./errors.ts";
import {
  failRemoteExecsForHost,
  registerWorker,
  requestWorkerStackExec,
  resolveStackExec,
  unregisterWorker,
} from "./remote.ts";

const registeredHosts = new Set<string>();

afterEach(() => {
  for (const hostId of registeredHosts) unregisterWorker(hostId);
  registeredHosts.clear();
});

function registerWorkerWithSocket(hostId: string, ws: any) {
  registeredHosts.add(hostId);
  registerWorker({
    hostId,
    name: hostId,
    info: { dockerVersion: null, os: null, arch: null, cpus: null, memory: null },
    stacks: [],
    inventory: null,
    lastSeen: Date.now(),
    ws,
  });
}

function registerRecordingWorker(hostId: string) {
  const sent: any[] = [];
  registerWorkerWithSocket(hostId, {
    send(payload: string) {
      sent.push(JSON.parse(payload));
    },
  });
  return sent;
}

async function captureError(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error("Expected promise to reject.");
}

const execInput = {
  stackName: "app",
  projectName: "app-project",
  service: "web",
  command: "echo hi",
};

describe("worker stack exec requests", () => {
  test("sends stack.exec and resolves the result", async () => {
    const hostId = "host-exec-success";
    const sent = registerRecordingWorker(hostId);

    const promise = requestWorkerStackExec(hostId, execInput);
    expect(sent).toHaveLength(1);
    const message = sent[0];
    expect(message).toMatchObject({
      type: "stack.exec",
      stackName: "app",
      projectName: "app-project",
      service: "web",
      command: "echo hi",
    });
    expect(typeof message.requestId).toBe("string");
    expect(message.requestId.length).toBeGreaterThan(0);

    resolveStackExec(message.requestId, { stdout: "hi\n", stderr: "", exitCode: 0 }, null, null);
    await expect(promise).resolves.toEqual({ stdout: "hi\n", stderr: "", exitCode: 0 });
  });

  test("rejects with ApiError on worker error responses", async () => {
    const hostId = "host-exec-error";
    const sent = registerRecordingWorker(hostId);

    const defaultCodePromise = requestWorkerStackExec(hostId, execInput);
    const defaultCodeRejection = captureError(defaultCodePromise);
    resolveStackExec(sent[0].requestId, null, "Service not found.", null);
    const defaultCodeError = await defaultCodeRejection;
    expect(defaultCodeError).toBeInstanceOf(ApiError);
    expect(defaultCodeError.status).toBe(500);
    expect(defaultCodeError.code).toBe("remote_exec_failed");
    expect(defaultCodeError.message).toBe("Service not found.");

    const customCodePromise = requestWorkerStackExec(hostId, execInput);
    const customCodeRejection = captureError(customCodePromise);
    resolveStackExec(sent[1].requestId, null, "Command failed to start.", "exec_failed");
    const customCodeError = await customCodeRejection;
    expect(customCodeError).toBeInstanceOf(ApiError);
    expect(customCodeError.status).toBe(500);
    expect(customCodeError.code).toBe("exec_failed");
    expect(customCodeError.message).toBe("Command failed to start.");
  });

  test("rejects with worker_offline when no worker connection is available", async () => {
    const missingHostId = "host-exec-missing";
    const missingError = await captureError(requestWorkerStackExec(missingHostId, execInput));
    expect(missingError).toBeInstanceOf(ApiError);
    expect(missingError.status).toBe(503);
    expect(missingError.code).toBe("worker_offline");
    expect(missingError.message).toBe("The worker for this host is not connected.");

    const disconnectedHostId = "host-exec-disconnected";
    registerWorkerWithSocket(disconnectedHostId, null);
    const disconnectedError = await captureError(requestWorkerStackExec(disconnectedHostId, execInput));
    expect(disconnectedError).toBeInstanceOf(ApiError);
    expect(disconnectedError.status).toBe(503);
    expect(disconnectedError.code).toBe("worker_offline");
    expect(disconnectedError.message).toBe("The worker for this host is not connected.");

    const closedHostId = "host-exec-closed";
    registerWorkerWithSocket(closedHostId, {
      send() {
        throw new Error("socket closed");
      },
    });
    const closedPromise = requestWorkerStackExec(closedHostId, execInput);
    const closedError = await captureError(closedPromise);
    expect(closedError).toBeInstanceOf(ApiError);
    expect(closedError.status).toBe(503);
    expect(closedError.code).toBe("worker_offline");
    expect(closedError.message).toBe("The worker for this host is not connected.");
  });

  test("fails only pending requests for the disconnected host", async () => {
    const hostA = "host-exec-a";
    const hostB = "host-exec-b";
    const sentA = registerRecordingWorker(hostA);
    const sentB = registerRecordingWorker(hostB);

    const promiseA = requestWorkerStackExec(hostA, execInput);
    const promiseB = requestWorkerStackExec(hostB, execInput);
    const rejectionA = captureError(promiseA);
    let resolvedB: unknown = null;
    const settledB = promiseB.then((result) => {
      resolvedB = result;
    });

    failRemoteExecsForHost(hostA, "Worker disconnected before the command finished.");
    const error = await rejectionA;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(503);
    expect(error.code).toBe("worker_offline");
    expect(error.message).toBe("Worker disconnected before the command finished.");

    resolveStackExec(sentA[0].requestId, { stdout: "late", stderr: "", exitCode: 0 }, null, null);
    resolveStackExec(sentB[0].requestId, { stdout: "b", stderr: "", exitCode: 0 }, null, null);
    await settledB;
    expect(resolvedB).toEqual({ stdout: "b", stderr: "", exitCode: 0 });
  });
});
