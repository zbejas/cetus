import YAML from "yaml";

export type CetusRole = "manager" | "worker";

export interface CetusStackDescriptor {
  role: CetusRole;
  containerId: string | null;
  projectName: string | null;
  service: string | null;
  workingDir: string | null;
  imageRef: string | null;
}

export interface CetusStackIdentityInput {
  name: string;
  projectName?: string | null;
  dir?: string | null;
  services?: Array<{ containerId?: string | null }> | null;
  compose?: string | null;
  env?: string | null;
}

export interface CetusStackCandidate extends CetusStackIdentityInput {
  id?: string | null;
}

export interface ClassifyCetusStackOptions {
  self?: CetusStackDescriptor | null;
}

export interface ClassifiedCetusStack {
  role: CetusRole | null;
  identityMatched: boolean;
  identitySelected: boolean;
}

export interface SelfContainerLike {
  containerId: string;
  imageRef: string;
  project: string;
  service: string;
  workingDir?: string | null;
  role?: CetusRole | null;
}

export function isCetusRole(value: unknown): value is CetusRole {
  return value === "manager" || value === "worker";
}

export function isCetusWorkerStackName(name: string, projectName?: string | null) {
  return name === "cetus-worker" || projectName === "cetus-worker";
}

export function normalizeCetusPath(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const normalized = trimmed
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/\/$/, "");
  return normalized || "/";
}

export function containerIdMatches(left: string | null | undefined, right: string | null | undefined) {
  if (!left || !right) return false;
  if (left === right) return true;
  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
  return shorter.length >= 12 && /^[0-9a-f]+$/i.test(shorter) && longer.startsWith(shorter);
}

function stringField(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export function buildCetusStackDescriptor(
  role: CetusRole,
  info: SelfContainerLike | null | undefined,
): CetusStackDescriptor {
  return {
    role,
    containerId: stringField(info?.containerId),
    projectName: stringField(info?.project),
    service: stringField(info?.service),
    workingDir: normalizeCetusPath(info?.workingDir),
    imageRef: stringField(info?.imageRef),
  };
}

export function parseCetusStackDescriptor(value: unknown): CetusStackDescriptor | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!isCetusRole(raw.role)) return null;
  return {
    role: raw.role,
    containerId: stringField(raw.containerId),
    projectName: stringField(raw.projectName) ?? stringField(raw.project),
    service: stringField(raw.service),
    workingDir: normalizeCetusPath(stringField(raw.workingDir)),
    imageRef: stringField(raw.imageRef),
  };
}

export function parseHostInfoCetusStack(
  info: string | Record<string, unknown> | null | undefined,
): CetusStackDescriptor | null {
  if (!info) return null;
  if (typeof info === "string") {
    try {
      return parseHostInfoCetusStack(JSON.parse(info) as Record<string, unknown>);
    } catch {
      return null;
    }
  }
  if (info.cetusStack !== undefined) {
    return parseCetusStackDescriptor(info.cetusStack);
  }
  return isCetusRole(info.role) ? parseCetusStackDescriptor(info) : null;
}

function hasCetusStackIdentity(descriptor: CetusStackDescriptor): boolean {
  return Boolean(descriptor.containerId || descriptor.projectName || descriptor.workingDir);
}

function normalizedBasename(value: string | null | undefined): string | null {
  const normalized = normalizeCetusPath(value);
  if (!normalized) return null;
  if (normalized === "/") return "/";
  const slash = normalized.lastIndexOf("/");
  return normalized.slice(slash + 1) || null;
}

// Evidence bits are ordered container ID > working directory > project name.
// Keeping every matched bit lets stronger evidence break ties at weaker levels.
const CONTAINER_ID_EVIDENCE = 4;
const WORKING_DIR_EVIDENCE = 2;
const PROJECT_NAME_EVIDENCE = 1;

function cetusStackIdentityMatchRank(stack: CetusStackIdentityInput, descriptor: CetusStackDescriptor): number {
  let rank = 0;
  if (descriptor.containerId && Array.isArray(stack.services)) {
    if (stack.services.some((service) => containerIdMatches(service?.containerId, descriptor.containerId))) {
      rank |= CONTAINER_ID_EVIDENCE;
    }
  }
  const workingDir = normalizeCetusPath(descriptor.workingDir);
  const stackDir = normalizeCetusPath(stack.dir);
  if (workingDir && stackDir && workingDir === stackDir) {
    rank |= WORKING_DIR_EVIDENCE;
  }
  if (descriptor.projectName && stack.projectName && descriptor.projectName === stack.projectName) {
    rank |= PROJECT_NAME_EVIDENCE;
  }
  return rank;
}

function cetusStackTieScore(stack: CetusStackIdentityInput, descriptor: CetusStackDescriptor): number {
  const projectName = descriptor.projectName;
  const workingDirName = normalizedBasename(descriptor.workingDir);
  const stackDirName = normalizedBasename(stack.dir);
  let score = 0;
  if (projectName) {
    if (stack.name === projectName) score += 8;
    if (stackDirName === projectName) score += 2;
  }
  if (workingDirName) {
    if (stack.name === workingDirName) score += 4;
    if (stackDirName === workingDirName) score += 1;
  }
  return score;
}

function compareStrings(left: string | null | undefined, right: string | null | undefined): number {
  const a = left ?? "";
  const b = right ?? "";
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function rankedCandidateIndexes(
  stacks: CetusStackCandidate[],
  descriptor: CetusStackDescriptor | null | undefined,
): Array<{ index: number; matchRank: number; tieScore: number }> {
  const scored = stacks.map((stack, index) => ({
    index,
    matchRank: descriptor ? cetusStackIdentityMatchRank(stack, descriptor) : 0,
    tieScore: descriptor ? cetusStackTieScore(stack, descriptor) : 0,
  }));
  scored.sort((left, right) => {
    if (left.matchRank !== right.matchRank) return right.matchRank - left.matchRank;
    if (left.tieScore !== right.tieScore) return right.tieScore - left.tieScore;
    const leftStack = stacks[left.index]!;
    const rightStack = stacks[right.index]!;
    const name = compareStrings(leftStack.name, rightStack.name);
    if (name !== 0) return name;
    const dir = compareStrings(normalizeCetusPath(leftStack.dir), normalizeCetusPath(rightStack.dir));
    if (dir !== 0) return dir;
    const id = compareStrings(leftStack.id, rightStack.id);
    if (id !== 0) return id;
    return left.index - right.index;
  });
  return scored;
}

export function matchesCetusStackIdentity(stack: CetusStackIdentityInput, descriptor: CetusStackDescriptor): boolean {
  return cetusStackIdentityMatchRank(stack, descriptor) > 0;
}

export function pickPreferredCetusStackCandidate<T extends CetusStackCandidate>(
  stacks: T[],
  descriptor: CetusStackDescriptor | null | undefined,
  options: { requireIdentityMatch?: boolean } = {},
): T | null {
  if (stacks.length === 0) return null;
  const ranked = rankedCandidateIndexes(stacks, descriptor);
  const top = ranked[0]!;
  if (options.requireIdentityMatch && (!descriptor || !hasCetusStackIdentity(descriptor) || top.matchRank === 0)) {
    return null;
  }
  return stacks[top.index] ?? null;
}

function parseEnvFile(text: string | null | undefined): Map<string, string> {
  const env = new Map<string, string>();
  if (!text) return env;
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice("export ".length).trim();
    const equals = line.indexOf("=");
    if (equals <= 0) continue;
    const key = line.slice(0, equals).trim();
    let value = line.slice(equals + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      const comment = value.indexOf(" #");
      if (comment >= 0) value = value.slice(0, comment).trim();
    }
    if (key) env.set(key, value);
  }
  return env;
}

function resolveComposeValue(raw: unknown, env: Map<string, string>): string {
  if (raw === null || raw === undefined) return "";
  let value = String(raw).trim();
  value = value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?-)([^}]*))?\}/g,
    (_match, name: string, operator: string | undefined, fallback: string | undefined) => {
      const envValue = env.get(name);
      if (operator) {
        const present = operator === ":-" ? envValue !== undefined && envValue !== "" : envValue !== undefined;
        return present ? envValue! : fallback ?? "";
      }
      return envValue ?? "";
    },
  );
  value = value.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_match, name: string) => env.get(name) ?? "");
  value = value.trim();
  if (
    (value.startsWith('"') && value.endsWith('"'))
    || (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1);
  }
  return value.trim().toLowerCase();
}

function serviceCetusMode(service: unknown, env: Map<string, string>): CetusRole | null {
  if (!service || typeof service !== "object" || Array.isArray(service)) return null;
  const definition = service as Record<string, unknown>;
  const environment = definition.environment;
  if (Array.isArray(environment)) {
    for (const entry of environment) {
      if (typeof entry !== "string") continue;
      const equals = entry.indexOf("=");
      const key = (equals >= 0 ? entry.slice(0, equals) : entry).trim();
      if (key !== "CETUS_MODE") continue;
      const raw = equals >= 0 ? entry.slice(equals + 1) : env.get("CETUS_MODE") ?? "";
      const mode = resolveComposeValue(raw, env);
      if (isCetusRole(mode)) return mode;
    }
  } else if (environment && typeof environment === "object") {
    const entries = environment as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(entries, "CETUS_MODE")) {
      const raw = entries.CETUS_MODE === null || entries.CETUS_MODE === undefined
        ? env.get("CETUS_MODE") ?? ""
        : entries.CETUS_MODE;
      const mode = resolveComposeValue(raw, env);
      if (isCetusRole(mode)) return mode;
    }
  }
  if (definition.env_file) {
    const envFile = definition.env_file;
    const referencesEnvFile = typeof envFile === "string"
      || Array.isArray(envFile)
      || (typeof envFile === "object" && envFile !== null);
    if (referencesEnvFile) {
      const mode = resolveComposeValue(env.get("CETUS_MODE") ?? "", env);
      if (isCetusRole(mode)) return mode;
    }
  }
  return null;
}

export function detectComposeCetusRole(
  composeText: string | null | undefined,
  envText?: string | null,
): CetusRole | null {
  if (!composeText) return null;
  let parsed: unknown;
  try {
    parsed = YAML.parse(composeText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const services = (parsed as Record<string, unknown>).services;
  if (!services || typeof services !== "object" || Array.isArray(services)) return null;
  const env = parseEnvFile(envText);
  for (const service of Object.values(services as Record<string, unknown>)) {
    const mode = serviceCetusMode(service, env);
    if (mode) return mode;
  }
  return null;
}

export function classifyCetusStacks(
  stacks: CetusStackCandidate[],
  options: ClassifyCetusStackOptions = {},
): ClassifiedCetusStack[] {
  const self = options.self ?? null;
  const hasIdentity = Boolean(self && hasCetusStackIdentity(self));
  let winnerIndex = -1;
  if (self && hasIdentity) {
    const top = rankedCandidateIndexes(stacks, self)[0];
    if (top && top.matchRank > 0) winnerIndex = top.index;
  }
  return stacks.map((stack, index) => {
    const legacyName = isCetusWorkerStackName(stack.name, stack.projectName);
    if (!self || !hasIdentity) {
      return {
        role: legacyName ? "worker" : detectComposeCetusRole(stack.compose, stack.env),
        identityMatched: false,
        identitySelected: false,
      };
    }
    const identityMatched = cetusStackIdentityMatchRank(stack, self) > 0;
    if (!identityMatched) {
      return {
        role: legacyName ? "worker" : null,
        identityMatched: false,
        identitySelected: false,
      };
    }
    if (index === winnerIndex) {
      return { role: self.role, identityMatched: true, identitySelected: true };
    }
    return {
      role: legacyName ? "worker" : null,
      identityMatched: true,
      identitySelected: false,
    };
  });
}

export function classifyCetusStackRole(
  stack: CetusStackIdentityInput,
  options: ClassifyCetusStackOptions = {},
): CetusRole | null {
  return classifyCetusStacks([stack], options)[0]?.role ?? null;
}

export function isCetusWorkerStack(row: {
  name: string;
  projectName?: string | null;
  cetusRole?: CetusRole | null;
}) {
  if (row.cetusRole === "worker") return true;
  if (row.cetusRole === "manager") return false;
  return isCetusWorkerStackName(row.name, row.projectName);
}

export function isCetusRoleStack(row: { cetusRole?: CetusRole | null }) {
  return row.cetusRole === "manager" || row.cetusRole === "worker";
}
