import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listSnapshotFiles, pruneStackSnapshots, stackSnapshotDir } from "./snapshots.ts";

describe("snapshot retention", () => {
  test("prunes oldest snapshots and keeps newest files", () => {
    const stackDir = fs.mkdtempSync(path.join(os.tmpdir(), "cetus-snapshots-"));
    try {
      const snapshotDir = stackSnapshotDir(stackDir);
      fs.mkdirSync(snapshotDir, { recursive: true });
      const base = new Date("2026-01-01T00:00:00.000Z").getTime();
      const names = ["oldest.yaml", "older.yaml", "middle.yaml", "newer.yaml", "newest.yaml"];
      names.forEach((name, index) => {
        const fullPath = path.join(snapshotDir, name);
        fs.writeFileSync(fullPath, `services: { web: { image: nginx:${index} } }\n`);
        const time = new Date(base + index * 60_000);
        fs.utimesSync(fullPath, time, time);
      });

      const removed = pruneStackSnapshots(stackDir, 2);

      expect([...removed].sort()).toEqual(["middle.yaml", "older.yaml", "oldest.yaml"]);
      const kept = listSnapshotFiles(stackDir).map((snapshot) => snapshot.file);
      expect(kept).toEqual(["newest.yaml", "newer.yaml"]);
      for (const name of removed) {
        expect(fs.existsSync(path.join(snapshotDir, name))).toBe(false);
      }
      for (const name of kept) {
        expect(fs.existsSync(path.join(snapshotDir, name))).toBe(true);
      }
    } finally {
      fs.rmSync(stackDir, { recursive: true, force: true });
    }
  });
});
