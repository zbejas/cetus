import { describe, expect, test } from "bun:test";
import { createSnapshotCoalescer } from "./snapshotCoalescer.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("snapshot coalescer", () => {
  test("never runs snapshots concurrently and collapses overlapping triggers into one follow-up", async () => {
    let runs = 0;
    let active = 0;
    let maxActive = 0;
    const gates: Array<ReturnType<typeof deferred>> = [];
    let secondStarted!: () => void;
    const secondRunStarted = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    const coalescer = createSnapshotCoalescer(async () => {
      runs += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (runs === 2) secondStarted();
      const gate = deferred();
      gates.push(gate);
      try {
        await gate.promise;
      } finally {
        active -= 1;
      }
    });

    const first = coalescer.trigger();
    expect(runs).toBe(1);
    const queuedA = coalescer.trigger();
    const queuedB = coalescer.trigger();
    const queuedC = coalescer.trigger();
    expect(runs).toBe(1);

    gates[0]!.resolve();
    await secondRunStarted;
    expect(runs).toBe(2);
    expect(gates).toHaveLength(2);
    expect(maxActive).toBe(1);

    gates[1]!.resolve();
    await Promise.all([first, queuedA, queuedB, queuedC]);
    expect(runs).toBe(2);
    expect(maxActive).toBe(1);
  });

  test("starts a fresh run after the coalescer goes idle", async () => {
    let runs = 0;
    const coalescer = createSnapshotCoalescer(async () => {
      runs += 1;
    });
    await coalescer.trigger();
    await coalescer.trigger();
    expect(runs).toBe(2);
  });

  test("reports errors, resets state, and keeps the next trigger working", async () => {
    let runs = 0;
    const errors: unknown[] = [];
    const coalescer = createSnapshotCoalescer(async () => {
      runs += 1;
      if (runs === 1) throw new Error("snapshot boom");
    }, (error) => {
      errors.push(error);
    });
    await coalescer.trigger();
    expect(runs).toBe(1);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("snapshot boom");

    await coalescer.trigger();
    expect(runs).toBe(2);
    expect(errors).toHaveLength(1);
  });
});
