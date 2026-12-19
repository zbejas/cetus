import fs from "node:fs";
import path from "node:path";

export interface SnapshotFile {
  file: string;
  fullPath: string;
  size: number;
  createdAt: string;
  mtimeMs: number;
}

export function stackSnapshotDir(stackDir: string) {
  return path.join(stackDir, ".cetus", "snapshots");
}

export function listSnapshotFiles(stackDir: string): SnapshotFile[] {
  const dir = stackSnapshotDir(stackDir);
  if (!fs.existsSync(dir)) return [];
  const files: SnapshotFile[] = [];
  for (const file of fs.readdirSync(dir)) {
    const fullPath = path.join(dir, file);
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
      files.push({
        file,
        fullPath,
        size: stat.size,
        createdAt: stat.mtime.toISOString(),
        mtimeMs: stat.mtimeMs,
      });
    } catch {
      // Ignore a file removed while scanning.
    }
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs || b.file.localeCompare(a.file));
}

export function pruneStackSnapshots(stackDir: string, keep: number): string[] {
  const limit = Math.max(1, Math.floor(keep));
  const removed: string[] = [];
  for (const snapshot of listSnapshotFiles(stackDir).slice(limit)) {
    try {
      fs.rmSync(snapshot.fullPath, { force: true });
      removed.push(snapshot.file);
    } catch {
      // Leave a snapshot that cannot be removed for the next retention pass.
    }
  }
  return removed;
}
