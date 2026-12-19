import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { docker } from "./docker.ts";

export function parseComposeServicesFromText(text: string): Record<string, any> {
  try {
    const parsed = YAML.parse(text) ?? {};
    if (!parsed || typeof parsed !== "object" || !parsed.services || typeof parsed.services !== "object") return {};
    return parsed.services as Record<string, any>;
  } catch {
    return {};
  }
}

export function resolveUpdateComposeArgs(services: Record<string, any>, profiles: string[] = []) {
  const names = Object.keys(services);
  const buildServices = names.filter((name) => Boolean(services[name]?.build));
  const pullServices = names.filter((name) => !services[name]?.build);
  const profileArgs = profiles.flatMap((profile) => ["--profile", profile]);
  const argsAfter = ["up", "-d", "--remove-orphans", ...profileArgs];
  if (names.length > 0 && pullServices.length === 0 && buildServices.length > 0) {
    return { args: ["build", ...buildServices], argsAfter, deployed: true };
  }
  return {
    args: pullServices.length > 0 ? ["pull", ...pullServices] : ["pull"],
    argsAfter,
    deployed: true,
  };
}

export async function loadComposeServices(
  dir: string,
  projectName: string,
  composeFile: string,
): Promise<Record<string, any>> {
  const resolved = await docker(
    ["compose", "-p", projectName, "config", "--format", "json"],
    { cwd: dir, timeoutMs: 20_000 },
  );
  if (resolved.exitCode === 0) {
    try {
      const parsed = JSON.parse(resolved.stdout) as { services?: Record<string, any> };
      if (parsed.services && typeof parsed.services === "object") return parsed.services;
    } catch {
      // Fall through to the raw YAML.
    }
  }

  try {
    const parsed = YAML.parse(fs.readFileSync(path.join(dir, composeFile), "utf8")) ?? {};
    return (parsed.services ?? {}) as Record<string, any>;
  } catch {
    return {};
  }
}
