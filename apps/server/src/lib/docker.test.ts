import { describe, expect, test } from "bun:test";
import { parseBytes, parseJsonArray, parseJsonLines, parseLabels, parsePublishedPorts } from "./docker.ts";

describe("docker parsing", () => {
  test("parses line-delimited json and arrays", () => {
    expect(parseJsonLines('{"a":1}\n{"b":2}\n')).toEqual([{ a: 1 }, { b: 2 }]);
    expect(parseJsonArray('[{"a":1},{"b":2}]')).toEqual([{ a: 1 }, { b: 2 }]);
    expect(parseJsonArray('{"a":1}')).toEqual([{ a: 1 }]);
  });

  test("parses compose labels", () => {
    expect(parseLabels("com.docker.compose.project=app,com.docker.compose.service=web")).toEqual({
      "com.docker.compose.project": "app",
      "com.docker.compose.service": "web",
    });
    expect(parseLabels("")).toEqual({});
  });

  test("parses human byte units", () => {
    expect(parseBytes("1B")).toBe(1);
    expect(parseBytes("1KB")).toBe(1000);
    expect(parseBytes("1KiB")).toBe(1024);
    expect(parseBytes("6.2MB")).toBe(6_200_000);
  });

  test("parses published docker ps ports and deduplicates", () => {
    expect(parsePublishedPorts("0.0.0.0:8080->80/tcp, [::]:8080->80/tcp, 127.0.0.1:5353->53/udp")).toEqual([
      { published: "8080", target: "80", protocol: "tcp", url: "http://localhost:8080" },
      { published: "5353", target: "53", protocol: "udp", url: "http://localhost:5353" },
    ]);
    expect(parsePublishedPorts("8443->443/tcp")).toEqual([
      { published: "8443", target: "443", protocol: "tcp", url: "http://localhost:8443" },
    ]);
    expect(parsePublishedPorts("")).toEqual([]);
    expect(parsePublishedPorts(null)).toEqual([]);
  });
});
