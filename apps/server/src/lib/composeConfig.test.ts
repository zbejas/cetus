import { describe, expect, test } from "bun:test";
import { parseComposeServicesFromText, resolveUpdateComposeArgs } from "./composeConfig.ts";

describe("update compose arguments", () => {
  test("builds instead of pulling when every service is built locally", () => {
    const services = parseComposeServicesFromText("services:\n  miner:\n    build: .\n    image: miner:latest\n");
    expect(resolveUpdateComposeArgs(services)).toEqual({
      args: ["build", "miner"],
      argsAfter: ["up", "-d", "--remove-orphans"],
      deployed: true,
    });
  });

  test("pulls only registry services in mixed stacks", () => {
    const services = parseComposeServicesFromText(
      "services:\n  app:\n    image: ghcr.io/example/app:latest\n  tool:\n    build: .\n    image: tool:latest\n",
    );
    expect(resolveUpdateComposeArgs(services, ["debug"])).toEqual({
      args: ["pull", "app"],
      argsAfter: ["up", "-d", "--remove-orphans", "--profile", "debug"],
      deployed: true,
    });
  });

  test("falls back to a full pull when the compose file cannot be parsed", () => {
    expect(resolveUpdateComposeArgs({})).toEqual({
      args: ["pull"],
      argsAfter: ["up", "-d", "--remove-orphans"],
      deployed: true,
    });
  });
});
