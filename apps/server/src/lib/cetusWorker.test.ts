import { describe, expect, test } from "bun:test";
import {
  buildCetusStackDescriptor,
  classifyCetusStacks,
  classifyCetusStackRole,
  detectComposeCetusRole,
  parseCetusStackDescriptor,
  pickPreferredCetusStackCandidate,
  type CetusStackDescriptor,
} from "./cetusWorker.ts";

const workerDescriptor: CetusStackDescriptor = {
  role: "worker",
  containerId: "1111111111111111111111111111111111111111111111111111111111111111",
  projectName: "cetus",
  service: "cetus",
  workingDir: "/opt/stacks/cetus",
  imageRef: "registry.example/custom/cetus:nightly",
};

const managerDescriptor: CetusStackDescriptor = {
  role: "manager",
  containerId: "2222222222222222222222222222222222222222222222222222222222222222",
  projectName: "cetus",
  service: "cetus",
  workingDir: "/opt/stacks/cetus",
  imageRef: "ghcr.io/zbejas/cetus:latest",
};

describe("Cetus stack identity classification", () => {
  test("matches a worker stack by container ID, project, or working directory", () => {
    const base = {
      name: "renamed",
      projectName: "other",
      dir: "/srv/other",
      compose: "services:\n  app:\n    image: nginx:alpine\n",
      env: "",
    };
    expect(classifyCetusStackRole({
      ...base,
      services: [{ containerId: workerDescriptor.containerId }],
    }, { self: workerDescriptor })).toBe("worker");
    expect(classifyCetusStackRole({
      ...base,
      projectName: "cetus",
    }, { self: workerDescriptor })).toBe("worker");
    expect(classifyCetusStackRole({
      ...base,
      dir: "/opt/stacks/cetus/",
    }, { self: workerDescriptor })).toBe("worker");
  });

  test("matches a short container ID against the full container ID", () => {
    const shortId = workerDescriptor.containerId!.slice(0, 12);
    expect(classifyCetusStackRole({
      name: "renamed",
      projectName: "other",
      dir: "/srv/other",
      services: [{ containerId: shortId }],
    }, { self: workerDescriptor })).toBe("worker");
  });

  test("matches the manager descriptor by project or working directory", () => {
    expect(classifyCetusStackRole({
      name: "control-plane",
      projectName: "cetus",
      dir: "/srv/control-plane",
    }, { self: managerDescriptor })).toBe("manager");
    expect(classifyCetusStackRole({
      name: "control-plane",
      projectName: "elsewhere",
      dir: "/opt/stacks/cetus/",
    }, { self: managerDescriptor })).toBe("manager");
  });

  test("does not classify an unrelated stack that only uses the Cetus image", () => {
    const compose = "services:\n  app:\n    image: ghcr.io/zbejas/cetus:latest\n";
    expect(classifyCetusStackRole({
      name: "experiment",
      projectName: "experiment",
      dir: "/opt/stacks/experiment",
      compose,
      env: "",
    }, { self: workerDescriptor })).toBeNull();
    expect(classifyCetusStackRole({
      name: "cetus-experiment",
      projectName: "cetus-experiment",
      dir: "/opt/stacks/cetus-experiment",
      compose,
      env: "",
      services: [{ containerId: "3333333333333333333333333333333333333333333333333333333333333333" }],
    }, { self: workerDescriptor })).toBeNull();
  });

  test("falls back to compose and env CETUS_MODE markers for old workers", () => {
    const composeObject = "services:\n  cetus:\n    image: registry.example/cetus:custom\n    environment:\n      CETUS_MODE: worker\n";
    const composeArray = "services:\n  cetus:\n    image: registry.example/cetus:custom\n    environment:\n      - CETUS_MODE=manager\n";
    const composeEnv = "services:\n  cetus:\n    image: registry.example/cetus:custom\n    environment:\n      CETUS_MODE: ${MODE}\n";
    const envFile = "services:\n  cetus:\n    image: registry.example/cetus:custom\n    env_file:\n      - .env\n";

    expect(detectComposeCetusRole(composeObject, "")).toBe("worker");
    expect(detectComposeCetusRole(composeArray, "")).toBe("manager");
    expect(detectComposeCetusRole(composeEnv, "MODE=worker\n")).toBe("worker");
    expect(detectComposeCetusRole(envFile, "CETUS_MODE=manager\n")).toBe("manager");
    expect(classifyCetusStackRole({
      name: "legacy",
      projectName: "legacy",
      compose: composeObject,
      env: "",
    })).toBe("worker");
  });

  test("keeps the legacy cetus-worker literal fallback", () => {
    expect(classifyCetusStackRole({
      name: "cetus-worker",
      projectName: "media",
      compose: "services:\n  web:\n    image: nginx:alpine\n",
    })).toBe("worker");
    expect(classifyCetusStackRole({
      name: "media",
      projectName: "cetus-worker",
      compose: "services:\n  web:\n    image: nginx:alpine\n",
    })).toBe("worker");
  });

  test("prefers matched self identity over compose markers", () => {
    const compose = "services:\n  cetus:\n    image: ghcr.io/zbejas/cetus:latest\n    environment:\n      CETUS_MODE: manager\n";
    expect(classifyCetusStackRole({
      name: "cetus",
      projectName: "cetus",
      dir: "/opt/stacks/cetus",
      compose,
    }, { self: workerDescriptor })).toBe("worker");
  });

  test("a descriptor with identity does not classify a different marker stack", () => {
    const compose = "services:\n  copy:\n    image: ghcr.io/zbejas/cetus:latest\n    environment:\n      CETUS_MODE: worker\n";
    expect(classifyCetusStackRole({
      name: "cetus-copy",
      projectName: "cetus-copy",
      dir: "/opt/stacks/cetus-copy",
      compose,
    }, { self: workerDescriptor })).toBeNull();
  });

  test("shared container ID candidates prefer an exact working directory match", () => {
    const descriptor: CetusStackDescriptor = {
      role: "worker",
      containerId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      projectName: "cetus",
      service: "cetus",
      workingDir: "/opt/stacks/renamed",
      imageRef: "registry.example/custom/cetus:nightly",
    };
    const nameCopy = {
      id: "copy",
      name: "cetus",
      projectName: "cetus",
      dir: "/opt/stacks/cetus",
      services: [{ containerId: descriptor.containerId }],
    };
    const real = {
      id: "real",
      name: "renamed",
      projectName: "cetus",
      dir: "/opt/stacks/renamed",
      services: [{ containerId: descriptor.containerId }],
    };

    for (const candidates of [[nameCopy, real], [real, nameCopy]]) {
      const classified = classifyCetusStacks(candidates, { self: descriptor });
      const byName = new Map(candidates.map((candidate, index) => [candidate.name, classified[index]!]));
      expect(byName.get("renamed")).toEqual({
        role: "worker",
        identityMatched: true,
        identitySelected: true,
      });
      expect(byName.get("cetus")).toEqual({
        role: null,
        identityMatched: true,
        identitySelected: false,
      });
      expect(pickPreferredCetusStackCandidate(candidates, descriptor)?.name).toBe("renamed");
    }
  });

  test("container ID evidence outranks working directory evidence for different candidates", () => {
    const descriptor: CetusStackDescriptor = {
      role: "worker",
      containerId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      projectName: "cetus",
      service: "cetus",
      workingDir: "/opt/stacks/renamed",
      imageRef: "registry.example/custom/cetus:nightly",
    };
    const containerOnly = {
      id: "cid",
      name: "cid-only",
      projectName: "other",
      dir: "/srv/other",
      services: [{ containerId: descriptor.containerId }],
    };
    const workingDirOnly = {
      id: "dir",
      name: "dir-only",
      projectName: "unrelated",
      dir: "/opt/stacks/renamed",
      services: [{ containerId: null }],
    };

    for (const candidates of [[workingDirOnly, containerOnly], [containerOnly, workingDirOnly]]) {
      const classified = classifyCetusStacks(candidates, { self: descriptor });
      const byName = new Map(candidates.map((candidate, index) => [candidate.name, classified[index]!]));
      expect(byName.get("cid-only")).toEqual({
        role: "worker",
        identityMatched: true,
        identitySelected: true,
      });
      expect(byName.get("dir-only")).toEqual({
        role: null,
        identityMatched: true,
        identitySelected: false,
      });
      expect(pickPreferredCetusStackCandidate(candidates, descriptor)?.name).toBe("cid-only");
    }
  });

  test("parses descriptors and rejects malformed roles", () => {
    const built = buildCetusStackDescriptor("worker", {
      containerId: "abc123",
      project: "cetus",
      service: "cetus",
      workingDir: "/opt/stacks/cetus/",
      imageRef: "registry.example/cetus:custom",
    });
    expect(built).toEqual({
      role: "worker",
      containerId: "abc123",
      projectName: "cetus",
      service: "cetus",
      workingDir: "/opt/stacks/cetus",
      imageRef: "registry.example/cetus:custom",
    });
    expect(parseCetusStackDescriptor(built)).toEqual(built);
    expect(parseCetusStackDescriptor({ role: "other" })).toBeNull();
    expect(parseCetusStackDescriptor(null)).toBeNull();
  });

  test("a worker descriptor without inspect identity still permits marker fallback", () => {
    const descriptor = buildCetusStackDescriptor("worker", null);
    expect(descriptor).toEqual({
      role: "worker",
      containerId: null,
      projectName: null,
      service: null,
      workingDir: null,
      imageRef: null,
    });
    expect(classifyCetusStackRole({
      name: "custom",
      projectName: "custom",
      compose: "services:\n  cetus:\n    environment:\n      - CETUS_MODE=worker\n",
    }, { self: descriptor })).toBe("worker");
  });
});
