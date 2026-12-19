import { describe, expect, test } from "bun:test";
import {
  isRateLimitError,
  parseRateLimit,
  parseRetryAfterSeconds,
  pullRateLimitBackoffMinutes,
  registryForImage,
} from "./rateLimit.ts";

describe("registry rate limits", () => {
  test("recognizes Docker Hub and HTTP 429 errors", () => {
    expect(isRateLimitError("Error response from daemon: toomanyrequests: You have reached your pull rate limit")).toBe(true);
    expect(isRateLimitError("[stderr] 429 Too Many Requests")).toBe(true);
    expect(isRateLimitError("received unexpected HTTP status: 429")).toBe(true);
    expect(isRateLimitError("status code 429 while requesting manifest")).toBe(true);
    expect(isRateLimitError("HTTP/1.1 429 Too Many Requests")).toBe(true);
    expect(isRateLimitError("unauthorized: authentication required")).toBe(false);
  });

  test("ignores pull progress lines that contain 429 sizes", () => {
    const output = [
      " 1.234 Downloading 429.5MB",
      " 1.567 Extracting 429.5MB",
      "[stderr] #5 0.123 Downloading 429.5MB",
      "f7e2a1c Extracting 429.5MB",
      "gluetun Pulling",
      "gluetun Waiting",
      "gluetun Verifying Checksum",
      "f7e2a1c Layer already exists",
      "429",
    ].join("\n");
    expect(isRateLimitError(output)).toBe(false);
    expect(parseRateLimit(output)).toEqual({ limited: false, retryAfterSeconds: null });
  });

  test("distinguishes real 429 errors from sizes and bare numbers", () => {
    expect(isRateLimitError("429")).toBe(false);
    expect(isRateLimitError("layer digest 429")).toBe(false);
    expect(isRateLimitError("error code 1429")).toBe(false);
    expect(isRateLimitError("failed with status 4290")).toBe(false);
    expect(isRateLimitError("Error response from daemon: 429 Too Many Requests")).toBe(true);
    expect(isRateLimitError("rate limit exceeded")).toBe(true);
  });

  test("parses Docker retry-after durations and bare seconds", () => {
    expect(parseRetryAfterSeconds("retry-after: 269.711µs")).toBeCloseTo(269.711e-6, 12);
    expect(parseRetryAfterSeconds("Retry-After: 269.711μs")).toBeCloseTo(269.711e-6, 12);
    expect(parseRetryAfterSeconds("retry-after: 500us")).toBeCloseTo(0.0005, 12);
    expect(parseRetryAfterSeconds("retry-after: 1500ms")).toBe(1.5);
    expect(parseRetryAfterSeconds("retry-after: 2.5s")).toBe(2.5);
    expect(parseRetryAfterSeconds("retry-after: 3m")).toBe(180);
    expect(parseRetryAfterSeconds("retry-after: 1.5h")).toBe(5400);
    expect(parseRetryAfterSeconds("retry-after: 120")).toBe(120);
    expect(parseRetryAfterSeconds("no header here")).toBeNull();
    expect(parseRetryAfterSeconds("retry-after: forever")).toBeNull();
  });

  test("parseRateLimit includes retry-after seconds", () => {
    const info = parseRateLimit("Error response from daemon: toomanyrequests: pull rate limit\nretry-after: 269.711µs");
    expect(info.limited).toBe(true);
    expect(info.retryAfterSeconds).toBeCloseTo(269.711e-6, 12);
  });

  test("clamps the backoff setting with a default of 2 minutes", () => {
    const previous = process.env.CETUS_PULL_RATE_LIMIT_BACKOFF_MINUTES;
    try {
      delete process.env.CETUS_PULL_RATE_LIMIT_BACKOFF_MINUTES;
      expect(pullRateLimitBackoffMinutes()).toBe(2);
      process.env.CETUS_PULL_RATE_LIMIT_BACKOFF_MINUTES = "not a number";
      expect(pullRateLimitBackoffMinutes()).toBe(2);
      process.env.CETUS_PULL_RATE_LIMIT_BACKOFF_MINUTES = "0";
      expect(pullRateLimitBackoffMinutes()).toBe(1);
      process.env.CETUS_PULL_RATE_LIMIT_BACKOFF_MINUTES = "1";
      expect(pullRateLimitBackoffMinutes()).toBe(1);
      process.env.CETUS_PULL_RATE_LIMIT_BACKOFF_MINUTES = "9999";
      expect(pullRateLimitBackoffMinutes()).toBe(1440);
      process.env.CETUS_PULL_RATE_LIMIT_BACKOFF_MINUTES = "360";
      expect(pullRateLimitBackoffMinutes()).toBe(360);
    } finally {
      if (previous === undefined) delete process.env.CETUS_PULL_RATE_LIMIT_BACKOFF_MINUTES;
      else process.env.CETUS_PULL_RATE_LIMIT_BACKOFF_MINUTES = previous;
    }
  });
});

describe("registry extraction from image refs", () => {
  test("normalizes Docker Hub aliases and bare images", () => {
    expect(registryForImage("nginx:latest")).toBe("docker.io");
    expect(registryForImage("library/nginx")).toBe("docker.io");
    expect(registryForImage("docker.io/library/nginx:latest")).toBe("docker.io");
    expect(registryForImage("index.docker.io/library/nginx")).toBe("docker.io");
    expect(registryForImage("registry-1.docker.io/library/nginx")).toBe("docker.io");
  });

  test("keeps explicit registries and ports", () => {
    expect(registryForImage("ghcr.io/zbejas/cetus:latest")).toBe("ghcr.io");
    expect(registryForImage("GHCR.IO/zbejas/cetus")).toBe("ghcr.io");
    expect(registryForImage("localhost:5000/app:tag")).toBe("localhost:5000");
    expect(registryForImage("localhost/app:tag")).toBe("localhost");
    expect(registryForImage("registry.example.com:5000/team/app")).toBe("registry.example.com:5000");
  });
});
