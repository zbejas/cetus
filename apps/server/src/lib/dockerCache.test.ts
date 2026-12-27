import { describe, expect, test } from "bun:test";
import { createInventoryCaches, INVENTORY_CACHE_TTLS, type CommandResult } from "./docker.ts";

function ok(stdout: string): CommandResult {
  return { stdout, stderr: "", exitCode: 0 };
}

function fail(stderr = "docker failed"): CommandResult {
  return { stdout: "", stderr, exitCode: 1 };
}

function createFixture() {
  const dockerCalls: string[][] = [];
  const localCalls: string[][] = [];
  const state = {
    failInfo: false,
    failImages: false,
    failVolumes: false,
    failNetworks: false,
    failSystemDf: false,
    failDf: false,
    imageTag: "1",
    serverVersion: "27.0.1",
  };

  const runDocker = async (args: string[], _options?: { timeoutMs?: number }): Promise<CommandResult> => {
    dockerCalls.push(args);
    if (args[0] === "info") {
      if (state.failInfo) return fail();
      return ok(JSON.stringify({
        ServerVersion: state.serverVersion,
        OperatingSystem: "Linux",
        KernelVersion: "6.8.0",
        Architecture: "x86_64",
        NCPU: 2,
        MemTotal: 4_000_000,
        DockerRootDir: "/var/lib/docker",
        Driver: "overlay2",
        Containers: 1,
        ContainersRunning: 1,
        ContainersPaused: 0,
        ContainersStopped: 0,
        Images: 2,
        Warnings: null,
      }));
    }
    if (args[0] === "version") return ok("1.47\n");
    if (args[0] === "ps") {
      return ok(JSON.stringify({
        ID: "container-1",
        Names: "app-web-1",
        Image: "nginx:latest",
        State: "running",
        Status: "Up 1 minute",
        Ports: "",
        CreatedAt: "now",
        RunningFor: "1 minute",
        Labels: "com.docker.compose.project=app,com.docker.compose.service=web",
      }));
    }
    if (args[0] === "images") {
      if (state.failImages) return fail();
      if (args.includes("dangling=true")) {
        return ok(JSON.stringify({
          Repository: "<none>",
          Tag: "<none>",
          ID: `sha256:dangling-${state.imageTag}`,
          Digest: "<none>",
          Size: "1MB",
          CreatedSince: "1d",
          CreatedAt: "now",
        }));
      }
      return ok(JSON.stringify({
        Repository: "nginx",
        Tag: "latest",
        ID: `sha256:image-${state.imageTag}`,
        Digest: "sha256:abc",
        Size: "10MB",
        CreatedSince: "1d",
        CreatedAt: "now",
      }));
    }
    if (args[0] === "volume") {
      if (state.failVolumes) return fail();
      return ok(JSON.stringify({
        Name: `vol-${state.imageTag}`,
        Driver: "local",
        Mountpoint: "/var/lib/docker/volumes/vol",
        Scope: "local",
        CreatedAt: "now",
      }));
    }
    if (args[0] === "network") {
      if (state.failNetworks) return fail();
      return ok(JSON.stringify({
        ID: "net-1",
        Name: `net-${state.imageTag}`,
        Driver: "bridge",
        Scope: "local",
        IPv6: "false",
        Internal: "false",
        CreatedAt: "now",
      }));
    }
    if (args[0] === "system") {
      if (state.failSystemDf) return fail();
      return ok(JSON.stringify({
        Type: `Images-${state.imageTag}`,
        TotalCount: "2",
        Active: "1",
        Size: "10MB",
        Reclaimable: "5MB",
      }));
    }
    return fail(`unexpected docker args: ${args.join(" ")}`);
  };

  const runLocal = async (args: string[], _options?: { timeoutMs?: number }): Promise<CommandResult> => {
    localCalls.push(args);
    if (state.failDf) return fail("df failed");
    return ok("Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/sda1 1000 400 600 40% /\n");
  };

  const count = (calls: string[][]) => {
    const result: Record<string, number> = {};
    for (const args of calls) {
      const key = args[0] === "images"
        ? (args.includes("dangling=true") ? "images:dangling" : "images")
        : args[0]!;
      result[key] = (result[key] ?? 0) + 1;
    }
    return result;
  };

  return {
    runDocker,
    runLocal,
    dockerCalls,
    localCalls,
    state,
    dockerCounts: () => count(dockerCalls),
    localCounts: () => count(localCalls),
  };
}

async function loadAll(caches: ReturnType<typeof createInventoryCaches>) {
  return Promise.all([
    caches.getDockerInfo(),
    caches.listImages(),
    caches.listVolumes(),
    caches.listNetworks(),
    caches.getSystemDf(),
    caches.getDiskUsage(),
  ]);
}

describe("docker inventory caches", () => {
  test("uses the documented TTLs", () => {
    expect(INVENTORY_CACHE_TTLS).toEqual({
      dockerInfoMs: 300_000,
      imagesMs: 60_000,
      volumesMs: 60_000,
      networksMs: 60_000,
      systemDfMs: 300_000,
      diskUsageMs: 60_000,
      containersMs: 1_500,
    });
  });

  test("spawns heavy helpers once within TTL and refreshes after expiry", async () => {
    const fixture = createFixture();
    let now = 0;
    const caches = createInventoryCaches(fixture.runDocker, fixture.runLocal, { now: () => now });

    const [info, images, volumes, networks, df, disk] = await loadAll(caches);
    expect(info?.serverVersion).toBe("27.0.1");
    expect(images).toHaveLength(2);
    expect(volumes).toHaveLength(1);
    expect(networks).toHaveLength(1);
    expect(df).toHaveLength(1);
    expect(disk).toEqual({ total: 1000 * 1024, used: 400 * 1024, available: 600 * 1024 });
    const initialDockerCounts = {
      info: 1,
      version: 1,
      images: 1,
      "images:dangling": 1,
      volume: 1,
      network: 1,
      system: 1,
    };
    expect(fixture.dockerCounts()).toEqual(initialDockerCounts);
    expect(fixture.localCounts()).toEqual({ df: 1 });

    await loadAll(caches);
    expect(fixture.dockerCounts()).toEqual(initialDockerCounts);
    expect(fixture.localCounts()).toEqual({ df: 1 });

    now = 60_000;
    fixture.state.imageTag = "2";
    const refreshedImages = await caches.listImages();
    expect(refreshedImages[0]?.id).toContain("-2");
    await Promise.all([caches.listVolumes(), caches.listNetworks(), caches.getDiskUsage()]);
    expect(fixture.dockerCounts()).toEqual({
      ...initialDockerCounts,
      images: 2,
      "images:dangling": 2,
      volume: 2,
      network: 2,
    });
    expect(fixture.localCounts()).toEqual({ df: 2 });

    await Promise.all([caches.getDockerInfo(), caches.getSystemDf()]);
    expect(fixture.dockerCounts().info).toBe(1);
    expect(fixture.dockerCounts().version).toBe(1);
    expect(fixture.dockerCounts().system).toBe(1);

    now = 300_000;
    fixture.state.imageTag = "3";
    fixture.state.serverVersion = "28.0.0";
    const [refreshedInfo, refreshedDf] = await Promise.all([caches.getDockerInfo(), caches.getSystemDf()]);
    expect(refreshedInfo?.serverVersion).toBe("28.0.0");
    expect(refreshedDf[0]?.type).toBe("Images-3");
    expect(fixture.dockerCounts().info).toBe(2);
    expect(fixture.dockerCounts().version).toBe(2);
    expect(fixture.dockerCounts().system).toBe(2);
  });

  test("coalesces concurrent heavy helper calls into one command", async () => {
    const fixture = createFixture();
    let systemDfStarts = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runDocker = async (args: string[], options?: { timeoutMs?: number }) => {
      if (args[0] === "system") {
        systemDfStarts += 1;
        await gate;
      }
      return fixture.runDocker(args, options);
    };
    const caches = createInventoryCaches(runDocker, fixture.runLocal);
    const first = caches.getSystemDf();
    const second = caches.getSystemDf();
    const third = caches.getSystemDf();
    expect(systemDfStarts).toBe(1);
    release();
    const [a, b, c] = await Promise.all([first, second, third]);
    expect(systemDfStarts).toBe(1);
    expect(a).toEqual(b);
    expect(b).toEqual(c);
    expect(a[0]?.type).toBe("Images-1");
    expect(fixture.dockerCounts()).toEqual({ system: 1 });
  });

  test("does not cache failed helper results", async () => {
    const fixture = createFixture();
    const caches = createInventoryCaches(fixture.runDocker, fixture.runLocal, { now: () => 0 });

    fixture.state.failInfo = true;
    expect(await caches.getDockerInfo()).toBeNull();
    expect(await caches.getDockerInfo()).toBeNull();
    expect(fixture.dockerCounts().info).toBe(2);
    fixture.state.failInfo = false;
    expect((await caches.getDockerInfo())?.serverVersion).toBe("27.0.1");
    expect(fixture.dockerCounts().info).toBe(3);
    expect((await caches.getDockerInfo())?.serverVersion).toBe("27.0.1");
    expect(fixture.dockerCounts().info).toBe(3);

    fixture.state.failImages = true;
    expect(await caches.listImages()).toEqual([]);
    fixture.state.failImages = false;
    fixture.state.imageTag = "9";
    expect((await caches.listImages())[0]?.id).toContain("-9");
    expect((await caches.listImages())[0]?.id).toContain("-9");
    expect(fixture.dockerCounts().images).toBe(2);
    expect(fixture.dockerCounts()["images:dangling"]).toBe(2);

    fixture.state.failVolumes = true;
    expect(await caches.listVolumes()).toEqual([]);
    fixture.state.failVolumes = false;
    expect((await caches.listVolumes())[0]?.name).toBe("vol-9");
    expect(fixture.dockerCounts().volume).toBe(2);

    fixture.state.failNetworks = true;
    expect(await caches.listNetworks()).toEqual([]);
    fixture.state.failNetworks = false;
    expect((await caches.listNetworks())[0]?.name).toBe("net-9");
    expect(fixture.dockerCounts().network).toBe(2);

    fixture.state.failSystemDf = true;
    expect(await caches.getSystemDf()).toEqual([]);
    fixture.state.failSystemDf = false;
    expect((await caches.getSystemDf())[0]?.type).toBe("Images-9");
    expect(fixture.dockerCounts().system).toBe(2);

    fixture.state.failDf = true;
    expect(await caches.getDiskUsage()).toBeNull();
    fixture.state.failDf = false;
    expect((await caches.getDiskUsage())?.used).toBe(400 * 1024);
    expect(fixture.localCounts().df).toBe(3);
  });

  test("does not cache thrown loader errors", async () => {
    let attempts = 0;
    let shouldThrow = true;
    const caches = createInventoryCaches(async (args) => {
      if (args[0] !== "volume") return fail();
      attempts += 1;
      if (shouldThrow) throw new Error("spawn failed");
      return ok(JSON.stringify({
        Name: "vol",
        Driver: "local",
        Mountpoint: "",
        Scope: "local",
        CreatedAt: "",
      }));
    }, async () => ok(""), { now: () => 0 });
    await expect(caches.listVolumes()).rejects.toThrow("spawn failed");
    shouldThrow = false;
    expect((await caches.listVolumes())[0]?.name).toBe("vol");
    expect(attempts).toBe(2);
  });

  test("invalidateInventoryCaches forces fresh results for every cached helper", async () => {
    const fixture = createFixture();
    const caches = createInventoryCaches(fixture.runDocker, fixture.runLocal, { now: () => 0 });
    await loadAll(caches);
    await caches.listContainers();

    fixture.state.imageTag = "2";
    fixture.state.serverVersion = "28.0.0";
    caches.invalidateInventoryCaches();

    const [info, images, volumes, networks, df, disk, containers] = await Promise.all([
      caches.getDockerInfo(),
      caches.listImages(),
      caches.listVolumes(),
      caches.listNetworks(),
      caches.getSystemDf(),
      caches.getDiskUsage(),
      caches.listContainers(),
    ]);
    expect(info?.serverVersion).toBe("28.0.0");
    expect(images[0]?.id).toContain("-2");
    expect(volumes[0]?.name).toBe("vol-2");
    expect(networks[0]?.name).toBe("net-2");
    expect(df[0]?.type).toBe("Images-2");
    expect(disk?.used).toBe(400 * 1024);
    expect(containers).toHaveLength(1);
    expect(fixture.dockerCounts()).toEqual({
      info: 2,
      version: 2,
      images: 2,
      "images:dangling": 2,
      volume: 2,
      network: 2,
      system: 2,
      ps: 2,
    });
    expect(fixture.localCounts()).toEqual({ df: 2 });
  });

  test("invalidation prevents an in-flight pre-invalidation load from repopulating the cache", async () => {
    let calls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const caches = createInventoryCaches(async (args) => {
      if (args[0] !== "volume") return fail();
      calls += 1;
      if (calls === 1) {
        await firstGate;
        return ok(JSON.stringify({
          Name: "stale",
          Driver: "local",
          Mountpoint: "",
          Scope: "local",
          CreatedAt: "",
        }));
      }
      return ok(JSON.stringify({
        Name: "fresh",
        Driver: "local",
        Mountpoint: "",
        Scope: "local",
        CreatedAt: "",
      }));
    }, async () => ok(""), { now: () => 0 });

    const oldCall = caches.listVolumes();
    expect(calls).toBe(1);
    caches.invalidateInventoryCaches();
    const freshCall = caches.listVolumes();
    expect(calls).toBe(2);
    const fresh = await freshCall;
    expect(fresh[0]?.name).toBe("fresh");
    releaseFirst();
    const stale = await oldCall;
    expect(stale[0]?.name).toBe("stale");
    expect((await caches.listVolumes())[0]?.name).toBe("fresh");
    expect(calls).toBe(2);
  });

  test("listContainers keeps manager TTL cache and worker force freshness", async () => {
    const fixture = createFixture();
    let now = 0;
    const caches = createInventoryCaches(fixture.runDocker, fixture.runLocal, { now: () => now });
    await caches.listContainers();
    await caches.listContainers();
    expect(fixture.dockerCounts().ps).toBe(1);

    now = 1_500;
    await caches.listContainers();
    expect(fixture.dockerCounts().ps).toBe(2);

    await caches.listContainers(true);
    expect(fixture.dockerCounts().ps).toBe(3);
    await caches.listContainers();
    expect(fixture.dockerCounts().ps).toBe(3);

    caches.invalidateInventoryCaches();
    await caches.listContainers();
    expect(fixture.dockerCounts().ps).toBe(4);
  });
});
