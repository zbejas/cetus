import os from "node:os";
import path from "node:path";
import { docker } from "./docker.ts";
import { isCetusRole, normalizeCetusPath, type CetusRole } from "./cetusWorker.ts";

export interface SelfContainerInfo {
  containerId: string;
  imageRef: string;
  project: string;
  service: string;
  workingDir: string | null;
  role: CetusRole | null;
}

function workingDirFromLabels(labels: Record<string, string>): string | null {
  const configured = labels["com.docker.compose.project.working_dir"];
  if (configured?.trim()) return normalizeCetusPath(configured);
  const configFiles = labels["com.docker.compose.project.config_files"];
  if (!configFiles?.trim()) return null;
  const first = configFiles.split(",").map((entry) => entry.trim()).find(Boolean);
  if (!first) return null;
  return normalizeCetusPath(path.dirname(first));
}

export async function getSelfContainerInfo(): Promise<SelfContainerInfo | null> {
  const hostname = os.hostname();
  const inspect = await docker(
    ["inspect", "--format", "{{json .Config.Labels}}\n{{.Id}}\n{{.Config.Image}}", hostname],
    { timeoutMs: 10_000 },
  );
  if (inspect.exitCode !== 0) return null;
  const lines = inspect.stdout.trim().split("\n");
  const rawLabels = lines[0] ?? "";
  let containerId = hostname;
  let rawImageRef = "";
  if (lines.length >= 3) {
    containerId = lines[1]?.trim() || hostname;
    rawImageRef = lines[2] ?? "";
  } else {
    rawImageRef = lines[1] ?? "";
  }
  let labels: Record<string, string> = {};
  try {
    labels = JSON.parse(rawLabels || "{}");
  } catch {
    return null;
  }
  const project = labels["com.docker.compose.project"];
  const service = labels["com.docker.compose.service"];
  const imageRef = rawImageRef.trim();
  if (!project || !service || !imageRef) return null;
  const labelRole = labels["io.zbejas.cetus.role"]?.trim();
  return {
    containerId,
    imageRef,
    project,
    service,
    workingDir: workingDirFromLabels(labels),
    role: isCetusRole(labelRole) ? labelRole : null,
  };
}
