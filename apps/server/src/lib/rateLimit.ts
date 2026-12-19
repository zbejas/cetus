export interface RateLimitInfo {
  limited: boolean;
  retryAfterSeconds: number | null;
}

const STRONG_RATE_LIMIT = /toomanyrequests|too\s+many\s+requests|rate[\s-]?limit/i;
const HTTP_429_CONTEXT = /\b(?:http(?:\/\d+(?:\.\d+)?)?|status(?:\s*code)?|code|response|returned|received|got|error)\b[^\d\r\n]{0,24}(?<![\d.])429(?![\d.])/i;
const PROGRESS_LINE = /^(?:Downloading|Extracting|Pulling|Pulled|Pull complete|Waiting|Verifying|Layer already exists|Already exists|Download complete|Pushing|Preparing|Mounted from)\b/i;
const PROGRESS_VALUE = /\b(?:Downloading|Extracting)\s+\d+(?:\.\d+)?\s*[KMGTPE]?i?B\b/i;

function normalizeLine(line: string) {
  return line
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/^\s*(?:\[(?:stderr|stdout)\]\s*)+/i, "")
    .trim();
}

function isProgressLine(line: string) {
  if (PROGRESS_VALUE.test(line)) return true;
  let core = line
    .replace(/^#\d+\s*/, "")
    .replace(/^(?:\d+(?:\.\d+)?\s+)+/, "")
    .replace(/^(?:[0-9a-f]{6,64}\s+)+/i, "");
  core = core.replace(/^\S+\s+(?=(?:Downloading|Extracting|Pulling|Pulled|Pull complete|Waiting|Verifying|Layer already exists|Already exists|Download complete)\b)/i, "");
  return PROGRESS_LINE.test(core);
}

export function isRateLimitError(text: string): boolean {
  if (!text) return false;
  for (const rawLine of text.split(/[\r\n]+/)) {
    const line = normalizeLine(rawLine);
    if (!line) continue;
    if (STRONG_RATE_LIMIT.test(line)) return true;
    if (isProgressLine(line)) continue;
    if (HTTP_429_CONTEXT.test(line)) return true;
  }
  return false;
}

function parseDurationSeconds(value: string): number | null {
  const trimmed = value.trim().replace(/^["']|["']$/g, "");
  if (!trimmed) return null;
  if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
  }
  const units: Record<string, number> = {
    ns: 1e-9,
    "µs": 1e-6,
    "μs": 1e-6,
    us: 1e-6,
    ms: 1e-3,
    s: 1,
    m: 60,
    h: 3600,
  };
  let index = 0;
  let total = 0;
  let matched = false;
  while (index < trimmed.length) {
    const match = /^(\d+(?:\.\d+)?|\.\d+)(ns|µs|μs|us|ms|s|m|h)/i.exec(trimmed.slice(index));
    if (!match) return null;
    const amount = Number(match[1]);
    const factor = units[match[2].toLowerCase()];
    if (!Number.isFinite(amount) || factor === undefined) return null;
    total += amount * factor;
    index += match[0].length;
    matched = true;
  }
  return matched && Number.isFinite(total) ? total : null;
}

export function parseRetryAfterSeconds(text: string): number | null {
  if (!text) return null;
  const pattern = /retry[-_\s]?after["']?\s*[:=]\s*["']?([^\s"',;\r\n]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const parsed = parseDurationSeconds(match[1]);
    if (parsed !== null) return parsed;
  }
  return null;
}

export function parseRateLimit(text: string): RateLimitInfo {
  const limited = isRateLimitError(text);
  return {
    limited,
    retryAfterSeconds: limited ? parseRetryAfterSeconds(text) : null,
  };
}

export function pullRateLimitBackoffMinutes(): number {
  const raw = process.env.CETUS_PULL_RATE_LIMIT_BACKOFF_MINUTES;
  if (raw === undefined || raw.trim() === "") return 2;
  const configured = Number(raw);
  if (!Number.isFinite(configured)) return 2;
  return Math.max(1, Math.min(1440, Math.floor(configured)));
}

const DOCKER_HUB_ALIASES = new Set(["docker.io", "index.docker.io", "registry-1.docker.io"]);

export function registryForImage(image: string): string {
  const value = String(image ?? "").trim().replace(/^https?:\/\//i, "");
  if (!value) return "docker.io";
  const slash = value.indexOf("/");
  let host = "docker.io";
  if (slash !== -1) {
    const first = value.slice(0, slash);
    if (first.includes(".") || first.includes(":") || first.toLowerCase() === "localhost") {
      host = first.toLowerCase();
    }
  }
  return DOCKER_HUB_ALIASES.has(host) ? "docker.io" : host;
}
