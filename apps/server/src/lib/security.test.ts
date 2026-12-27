import { describe, expect, test } from "bun:test";
import type { Actor } from "@shared/types.ts";
import { actorCanTarget, type ActorAccess } from "./security.ts";

const user: Actor = { type: "user", id: "user-1", name: "Admin", role: "admin", scopes: ["*"] };
const key: Actor = { type: "key", id: "key-1", name: "CI", role: "key", scopes: ["stacks:read"], keyId: "key-1" };

function keyAccess(overrides: Partial<ActorAccess> = {}): ActorAccess {
  const hostRestricted = overrides.hostRestricted ?? false;
  const stackRestricted = overrides.stackRestricted ?? false;
  return {
    kind: "key",
    restricted: hostRestricted || stackRestricted,
    hostRestricted,
    stackRestricted,
    allowedHostIds: [],
    allowedStackIds: [],
    ...overrides,
  };
}

function userAccess(overrides: Partial<ActorAccess> = {}): ActorAccess {
  return {
    kind: "user",
    restricted: true,
    hostRestricted: true,
    stackRestricted: true,
    allowedHostIds: [],
    allowedStackIds: [],
    ...overrides,
  };
}

describe("api key targets", () => {
  test("admin users are never narrowed", () => {
    expect(actorCanTarget(user, { hostId: "host-a", stackId: null })).toBe(true);
  });

  test("keys without targets see every target", () => {
    const access = keyAccess();
    expect(actorCanTarget(key, { hostId: "host-a", stackId: "stack-a" }, access)).toBe(true);
    expect(actorCanTarget(key, { hostId: null, stackId: null }, access)).toBe(true);
  });

  test("host targets require the host", () => {
    const access = keyAccess({ hostRestricted: true, allowedHostIds: ["host-a"] });
    expect(actorCanTarget(key, { hostId: "host-a", stackId: null }, access)).toBe(true);
    expect(actorCanTarget(key, { hostId: "host-b", stackId: null }, access)).toBe(false);
    expect(actorCanTarget(key, { hostId: null, stackId: null }, access)).toBe(false);
  });

  test("stack targets require the stack", () => {
    const access = keyAccess({ stackRestricted: true, allowedStackIds: ["stack-a"] });
    expect(actorCanTarget(key, { hostId: "host-a", stackId: "stack-a" }, access)).toBe(true);
    expect(actorCanTarget(key, { hostId: "host-a", stackId: "stack-b" }, access)).toBe(false);
    expect(actorCanTarget(key, { hostId: "host-a", stackId: null }, access)).toBe(false);
  });

  test("both targets must match", () => {
    const access = keyAccess({
      hostRestricted: true,
      stackRestricted: true,
      allowedHostIds: ["host-a"],
      allowedStackIds: ["stack-a"],
    });
    expect(actorCanTarget(key, { hostId: "host-a", stackId: "stack-a" }, access)).toBe(true);
    expect(actorCanTarget(key, { hostId: "host-b", stackId: "stack-a" }, access)).toBe(false);
    expect(actorCanTarget(key, { hostId: "host-a", stackId: "stack-b" }, access)).toBe(false);
  });
});

describe("restricted user targets", () => {
  const restrictedUser: Actor = { type: "user", id: "user-2", name: "Viewer", role: "viewer", scopes: ["stacks:read"] };

  test("stack targets win when a stack id is provided", () => {
    const access = userAccess({
      allowedHostIds: ["host-a"],
      allowedStackIds: ["stack-a", "stack-other-host"],
    });
    expect(actorCanTarget(restrictedUser, { hostId: "host-b", stackId: "stack-other-host" }, access)).toBe(true);
    expect(actorCanTarget(restrictedUser, { hostId: "host-a", stackId: "stack-b" }, access)).toBe(false);
  });

  test("host targets are checked when no stack is provided", () => {
    const access = userAccess({ allowedHostIds: ["host-a"], allowedStackIds: ["stack-a"] });
    expect(actorCanTarget(restrictedUser, { hostId: "host-a", stackId: null }, access)).toBe(true);
    expect(actorCanTarget(restrictedUser, { hostId: "host-b", stackId: null }, access)).toBe(false);
    expect(actorCanTarget(restrictedUser, { hostId: null, stackId: null }, access)).toBe(false);
  });
});
