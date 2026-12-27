import { expect, test } from "@playwright/test";
import type { APIRequestContext, Page, Request } from "@playwright/test";

const LOCAL_HOST_ID = "host-local";
const E2E_GROUP_PREFIXES = [
  "E2E Homelab VMs",
  "E2E Grants ",
  "E2E Empty ",
  "E2E Mobile Group ",
  "E2E Registry Group ",
  "E2E Registry Dialog ",
  "E2E Key Group ",
  "E2E Rename Group ",
  "E2E Rename Restricted ",
];

type HostGroupRow = {
  id: string;
  name: string;
  color: string;
  hostCount?: number;
};

async function signIn(page: Page, email: string, password: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.locator("#password").fill(password);
  const submit = page.getByRole("button", { name: /enter fleet/i });
  await submit.click();

  // Cetus limits sign-ins to 20 per minute per client and better-auth allows
  // three per 10 seconds. A fast pass over the full serial suite can hit a
  // limit while earlier tests are still inside the window. Wait for the
  // longest window to clear, then retry once.
  const rateLimited = page.getByText(/Request failed with 429|Too many requests/);
  await Promise.race([
    page.waitForURL(/\/$/, { timeout: 9_000 }).catch(() => null),
    rateLimited.waitFor({ state: "visible", timeout: 9_000 }).catch(() => null),
  ]);
  if (await rateLimited.isVisible().catch(() => false)) {
    await page.waitForTimeout(61_000);
    await submit.click();
  }

  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: /overview/i }).first()).toBeVisible();
  await expect(page.locator(".topbar-host")).toHaveCount(0);
}

async function login(page: Page) {
  await signIn(
    page,
    process.env.CETUS_E2E_EMAIL ?? "admin@cetus.local",
    process.env.CETUS_E2E_PASSWORD ?? "cetus-admin",
  );
}

async function cleanupE2EGroups(request: APIRequestContext) {
  try {
    const response = await request.get("/api/host-groups");
    if (!response.ok()) return;
    const groups = await response.json() as HostGroupRow[];
    for (const group of groups) {
      if (!E2E_GROUP_PREFIXES.some((prefix) => group.name.startsWith(prefix))) continue;
      await request.delete(`/api/host-groups/${group.id}`).catch(() => null);
    }
  } catch {
    // Best effort cleanup before a test starts.
  }
}

async function deleteGroupsByName(request: APIRequestContext, names: string[]) {
  try {
    const response = await request.get("/api/host-groups");
    if (!response.ok()) return;
    const groups = await response.json() as HostGroupRow[];
    for (const group of groups) {
      if (!names.includes(group.name)) continue;
      await request.delete(`/api/host-groups/${group.id}`).catch(() => null);
    }
  } catch {
    // Best effort cleanup.
  }
}

async function deleteGroupById(request: APIRequestContext, id: string) {
  try {
    await request.delete(`/api/host-groups/${id}`);
  } catch {
    // Best effort cleanup.
  }
}

async function unassignHost(request: APIRequestContext, hostId = LOCAL_HOST_ID) {
  try {
    await request.patch(`/api/hosts/${hostId}`, { data: { groupId: null } });
  } catch {
    // Best effort cleanup.
  }
}

async function resetAdminPreferences(request: APIRequestContext) {
  try {
    await request.put("/api/preferences", {
      data: {
        ui: {
          stacksGrouped: true,
          collapsedStackGroups: [],
          collapsedOverviewGroups: [],
          collapsedHostGroups: [],
        },
      },
    });
  } catch {
    // Best effort cleanup.
  }
}

test.describe.configure({ mode: "serial" });

test("signs in and opens the stack cockpit", async ({ page }) => {
  await login(page);

  await page.goto("/stacks");
  await expect(page.getByRole("heading", { name: /^stacks$/i }).first()).toBeVisible();
  await expect(page.locator("table").or(page.getByText("No stacks yet"))).toBeVisible();

  const firstStack = page.locator("tbody tr").first();
  if (await firstStack.count() > 0) {
    const stackName = (await firstStack.locator("strong").first().textContent())?.trim() ?? "";
    await firstStack.click();
    await expect(page).toHaveURL(/\/stacks\/[^/]+$/);
    if (stackName) {
      await expect(page.getByRole("heading", { name: stackName, level: 2 })).toBeVisible();
    }
    await expect(page.getByText("Services", { exact: true }).first()).toBeVisible();

    const logsButton = page.getByRole("button", { name: /^Logs for / }).first();
    if (await logsButton.count() > 0) {
      const label = (await logsButton.getAttribute("aria-label")) ?? "";
      const service = label.replace(/^Logs for /, "").trim();
      await logsButton.click();
      if (service) {
        const serviceOption = page.locator(".stack-log-selector select").getByRole("option", { name: service, exact: true });
        if (await serviceOption.count() > 0) {
          await expect(page.locator(".stack-log-selector select")).toHaveValue(service);
          await expect(page.locator(".log-source-title")).toContainText(`/ ${service}`);
        }
      }
    }

    const editButton = page.getByRole("button", { name: /edit compose/i });
    if (await editButton.isEnabled().catch(() => false)) {
      await editButton.click();
      await expect(page.getByRole("button", { name: /save draft/i })).toBeVisible();
      await expect(page.locator(".editor-files")).toContainText("compose.yaml");
      await page.getByRole("button", { name: /close editor/i }).click();
    }
  }

  await page.locator('a[aria-label="Hosts"]').first().click();
  await expect(page).toHaveURL(/\/hosts$/);
  await expect(page.getByRole("heading", { name: /^hosts$/i }).first()).toBeVisible();
  await expect(page.locator(".host-card").first()).toBeVisible();

  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: /settings/i }).first()).toBeVisible();
  const settingsNav = page.getByRole("navigation", { name: "Settings sections" });
  await expect(settingsNav.getByRole("button", { name: "Authentication" })).toBeVisible();
  await expect(settingsNav.getByRole("button", { name: "Mail" })).toBeVisible();
  await expect(settingsNav.getByRole("button", { name: "Notifications" })).toBeVisible();
  await settingsNav.getByRole("button", { name: "Backups" }).click();
  await expect(page.getByRole("heading", { name: "Backups", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /run backup/i })).toBeVisible();
  await settingsNav.getByRole("button", { name: "Appearance" }).click();
  await page.getByRole("button", { name: /^Iris/ }).first().click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.palette)).toBe("iris");
  await expect(page.getByRole("button", { name: /^Iris/ }).first()).toHaveAttribute("data-active", "true");
  await page.getByRole("button", { name: /^Glacier/ }).first().click();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.palette)).toBe("glacier");
});

test("tails container logs and filters them", async ({ page }) => {
  await login(page);
  const sourcesResponse = await page.request.get("/api/logs/sources");
  expect(sourcesResponse.status()).toBe(200);
  const sources = await sourcesResponse.json();
  if (!Array.isArray(sources) || sources.length === 0) {
    test.skip(true, "No container log sources are available.");
    return;
  }
  await page.goto("/logs");
  await expect(page.locator(".topbar-title h1")).toHaveText("Logs");
  await expect(page.locator(".log-pane")).toHaveCount(1);

  if (await page.locator(".log-row").count() === 0) {
    test.skip(true, "No running container logs are available.");
    return;
  }

  const firstMessage = await page.locator(".log-message").first().innerText();
  const compact = firstMessage.replace(/\s+/g, "");
  if (!compact) {
    test.skip(true, "The first log message has no text to filter.");
    return;
  }
  const token = compact.slice(0, 8);
  await page.getByPlaceholder("Filter logs").first().fill(token);
  await expect(page.locator(".log-message mark").first()).toBeVisible();
  await expect(page.locator(".log-match-count").first()).not.toHaveText("0");

  const pause = page.getByRole("button", { name: "Pause logs" }).first();
  const logState = page.locator(".log-state").first();
  if (await pause.count() > 0 && (await logState.getAttribute("data-status")) === "live") {
    await pause.click();
    await expect(logState).toHaveText("PAUSED");
    await page.getByRole("button", { name: "Resume logs" }).first().click();
    await expect.poll(async () => logState.getAttribute("data-status")).toMatch(/^(live|ended)$/);
  }

  const unselected = page.locator('.logs-source-row[data-selected="false"]').first();
  if (await unselected.count() > 0) {
    await unselected.getByRole("button", { name: /new panel/i }).click();
    await expect(page.locator(".log-pane")).toHaveCount(2);
    await page.locator(".log-pane").first().getByRole("button", { name: /focus this pane/i }).click();
    await expect(page.locator(".log-pane")).toHaveCount(1);
    await page.getByRole("button", { name: /show all panes/i }).click();
    await expect(page.locator(".log-pane")).toHaveCount(2);
  }
});

test("creates a scoped key and calls MCP", async ({ page }) => {
  await login(page);

  const keyResponse = await page.request.post("/api/keys", {
    data: {
      name: "e2e-mcp",
      scopes: ["mcp:read", "stacks:read", "hosts:read", "logs:read"],
    },
  });
  expect(keyResponse.status()).toBe(200);
  const key = await keyResponse.json();
  expect(key.secret).toMatch(/^cetus_/);

  const mcpResponse = await page.request.post("/mcp", {
    headers: { Authorization: `Bearer ${key.secret}` },
    data: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
  });
  expect(mcpResponse.status()).toBe(200);
  const mcp = await mcpResponse.json();
  const toolNames = mcp.result.tools.map((tool: { name: string }) => tool.name);
  expect(toolNames).toContain("list_stacks");
  expect(toolNames).toContain("get_stack");
  expect(toolNames).toContain("get_stack_compose");
  expect(toolNames).not.toContain("deploy_stack");
  expect(toolNames).not.toContain("delete_stack");

  const callResponse = await page.request.post("/mcp", {
    headers: { Authorization: `Bearer ${key.secret}` },
    data: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_stacks", arguments: {} } },
  });
  expect(callResponse.status()).toBe(200);
  const call = await callResponse.json();
  expect(call.result.content[0].text).toBeTruthy();

  const prematureDelete = await page.request.delete(`/api/keys/${key.summary.id}/permanent`);
  expect(prematureDelete.status()).toBe(422);

  const revoke = await page.request.delete(`/api/keys/${key.summary.id}`);
  expect(revoke.status()).toBe(200);

  const remove = await page.request.delete(`/api/keys/${key.summary.id}/permanent`);
  expect(remove.status()).toBe(200);
  const remaining = await page.request.get("/api/keys");
  const remainingKeys = await remaining.json();
  expect(remainingKeys.some((entry: { id: string }) => entry.id === key.summary.id)).toBe(false);
});

test("creates and removes a backup", async ({ page }) => {
  await login(page);
  const created = await page.request.post("/api/backups");
  expect(created.status()).toBe(200);
  const backup = await created.json();
  expect(backup.status).toBe("complete");
  expect(backup.size).toBeGreaterThan(0);

  const listed = await page.request.get("/api/backups");
  expect(listed.status()).toBe(200);
  const backups = await listed.json();
  expect(backups.some((entry: { id: string }) => entry.id === backup.id)).toBe(true);

  const archive = await page.request.get(`/api/backups/${backup.id}/download`);
  expect(archive.status()).toBe(200);
  expect(archive.headers()["content-type"]).toContain("application/gzip");

  const refused = await page.request.delete(`/api/backups/${backup.id}`);
  expect(refused.status()).toBe(422);
  const removed = await page.request.delete(`/api/backups/${backup.id}?confirm=true`);
  expect(removed.status()).toBe(200);
  const after = await page.request.get("/api/backups");
  const remaining = await after.json();
  expect(remaining.some((entry: { id: string }) => entry.id === backup.id)).toBe(false);
});

test("provisions a user with a one-time invite", async ({ page }) => {
  await login(page);
  const email = `e2e-invite-${Date.now()}@cetus.local`;
  const password = "e2e-invite-pass-123";

  const created = await page.request.post("/api/invites", {
    data: { email, name: "E2E Invite", role: "operator" },
  });
  expect(created.status()).toBe(200);
  const invite = await created.json();

  await page.goto(`/invite/${invite.token}`);
  await expect(page.getByRole("heading", { name: /create your account/i })).toBeVisible();
  await expect(page.locator("#invite-email")).toHaveValue(email);
  await page.locator("#invite-password").fill(password);
  await page.locator("#invite-confirm").fill(password);
  await page.getByRole("button", { name: /create account/i }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByText("Account created")).toBeVisible();

  await signIn(page, email, password);
  await page.goto("/settings");
  const settingsNav = page.getByRole("navigation", { name: "Settings sections" });
  await expect(settingsNav.getByRole("button", { name: "Appearance" })).toBeVisible();
  await expect(settingsNav.getByRole("button", { name: "Users & invites" })).toHaveCount(0);

  await page.context().clearCookies();
  let adminLogin = await page.request.post("/api/auth/sign-in/email", {
    data: {
      email: process.env.CETUS_E2E_EMAIL ?? "admin@cetus.local",
      password: process.env.CETUS_E2E_PASSWORD ?? "cetus-admin",
    },
  });
  if (adminLogin.status() === 429) {
    await page.waitForTimeout(10_500);
    adminLogin = await page.request.post("/api/auth/sign-in/email", {
      data: {
        email: process.env.CETUS_E2E_EMAIL ?? "admin@cetus.local",
        password: process.env.CETUS_E2E_PASSWORD ?? "cetus-admin",
      },
    });
  }
  expect(adminLogin.status()).toBe(200);
  const users = await page.request.get("/api/users");
  expect(users.status()).toBe(200);
  const provisioned = (await users.json()).find((user: { email: string }) => user.email === email);
  expect(provisioned).toBeTruthy();
  const removed = await page.request.delete(`/api/users/${provisioned.id}`);
  expect(removed.status()).toBe(200);
});

test("stores a per-host registry credential without returning its secret", async ({ page }) => {
  await login(page);
  const hostsResponse = await page.request.get("/api/hosts");
  expect(hostsResponse.status()).toBe(200);
  const hosts = await hostsResponse.json();
  const localHost = hosts.find((host: { kind: string }) => host.kind === "local");
  expect(localHost).toBeTruthy();

  const registry = `registry-${Date.now()}.example.com`;
  const created = await page.request.post("/api/registries", {
    data: { registry, username: "e2e-user", secret: "e2e-registry-secret", hostIds: [localHost.id] },
  });
  expect(created.status()).toBe(200);
  const credential = await created.json();
  expect(JSON.stringify(credential)).not.toContain("e2e-registry-secret");
  expect(credential.registry).toBe(registry);
  expect(credential.hosts.map((host: { id: string }) => host.id)).toEqual([localHost.id]);

  const duplicate = await page.request.post("/api/registries", {
    data: { registry, username: "other", secret: "other-secret", hostIds: [localHost.id] },
  });
  expect(duplicate.status()).toBe(422);
  expect((await duplicate.json()).code).toBe("registry_host_conflict");

  await page.goto("/settings");
  await page.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Registries" }).click();
  await expect(page.getByRole("cell", { name: registry, exact: true })).toBeVisible();

  const removed = await page.request.delete(`/api/registries/${credential.id}`);
  expect(removed.status()).toBe(200);
  const remaining = await (await page.request.get("/api/registries")).json();
  expect(remaining.some((entry: { id: string }) => entry.id === credential.id)).toBe(false);
});

test("shows the worker Cetus version on the hosts page", async ({ page }) => {
  await login(page);
  const hosts = await (await page.request.get("/api/hosts")).json();
  const worker = hosts.find((host: { kind: string }) => host.kind === "worker") as
    | { cetusVersion: string | null; workerUpdateAvailable: boolean; workerUpdateSupported: boolean }
    | undefined;
  if (!worker) {
    test.skip(true, "No worker host is connected.");
    return;
  }
  expect("cetusVersion" in worker).toBe(true);
  expect("workerUpdateAvailable" in worker).toBe(true);
  expect("workerUpdateSupported" in worker).toBe(true);

  await page.goto("/hosts");
  await expect(page.getByText(/Cetus/).first()).toBeVisible();
  if (!worker.cetusVersion) {
    await expect(page.getByText("Manual update").first()).toBeVisible();
  }
});

test("keeps operation lists compact and loads output on demand", async ({ page }) => {
  await login(page);
  const compact = await (await page.request.get("/api/operations?compact=1")).json();
  for (const operation of compact) expect(operation.output).toBe("");
  if (compact.length > 0) {
    const full = await (await page.request.get(`/api/operations/${compact[0].id}`)).json();
    expect(typeof full.output).toBe("string");
  }
});

test("exposes the update queue and rejects an empty order", async ({ page }) => {
  await login(page);
  const view = await (await page.request.get("/api/update-queue")).json();
  expect(Array.isArray(view.active)).toBe(true);
  expect(Array.isArray(view.recent)).toBe(true);
  const empty = await page.request.put("/api/update-queue/order", { data: { ids: [] } });
  expect(empty.status()).toBe(422);
});

test("navigates settings sections and keeps the section in the URL", async ({ page }) => {
  await login(page);
  await page.goto("/settings");
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  await expect(nav).toBeVisible();
  await expect(nav.getByRole("group", { name: "Integrations" })).toBeVisible();
  await nav.getByRole("button", { name: "Backups" }).click();
  await expect(page.getByRole("heading", { name: "Backups", exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\?tab=backup/);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Backups", exact: true })).toBeVisible();
  await expect(nav.getByRole("button", { name: "Backups" })).toHaveAttribute("aria-current", "page");
});

test("opens the tasks page and its editor", async ({ page }) => {
  await login(page);
  await page.goto("/tasks");
  await expect(page.getByRole("heading", { name: "Tasks" }).first()).toBeVisible();
  const newTask = page.getByRole("button", { name: "New task" }).first();
  await expect(newTask).toBeVisible();
  if (await newTask.isEnabled().catch(() => false)) {
    await newTask.click();
    await expect(page.getByRole("dialog", { name: "New task" })).toBeVisible();
    await expect(page.getByLabel(/^Name/)).toBeVisible();
    await page.getByRole("button", { name: "Close dialog" }).click();
  }
});

test("exposes bulk worker updates", async ({ page }) => {
  await login(page);
  const response = await page.request.post("/api/hosts/self-update", { data: {} });
  expect(response.status()).toBe(200);
  const result = await response.json();
  expect(Array.isArray(result.started)).toBe(true);
  expect(Array.isArray(result.skipped)).toBe(true);
  await page.goto("/hosts");
  await expect(page.getByRole("button", { name: "Update all" })).toBeVisible();
});

test("rejects an anonymous API request", async ({ page }) => {
  const response = await page.request.get("/api/stacks");
  expect(response.status()).toBe(401);
});

test("manages host groups across grouped fleet surfaces", async ({ page }) => {
  test.setTimeout(90_000);
  const groupName = "E2E Homelab VMs";
  const editedName = `${groupName} Edited`;
  await login(page);
  await cleanupE2EGroups(page.request);
  await unassignHost(page.request);
  await resetAdminPreferences(page.request);
  let groupId: string | null = null;
  try {
    await page.goto("/hosts");
    await expect(page.getByRole("heading", { name: /^hosts$/i }).first()).toBeVisible();
    await page.getByRole("button", { name: "Manage groups" }).click();
    const manage = page.getByRole("dialog", { name: "Manage host groups" });
    await expect(manage).toBeVisible();
    await manage.locator("#new-host-group-name").fill(groupName);
    await manage
      .getByRole("group", { name: "New group color" })
      .getByRole("button", { name: "New group color: iris" })
      .click();
    await manage.getByRole("button", { name: "Add group" }).click();
    await expect(page.getByText("Host group created")).toBeVisible();
    await expect(manage.getByLabel(`Name for ${groupName}`)).toBeVisible();

    const createdResponse = await page.request.get("/api/host-groups");
    expect(createdResponse.status()).toBe(200);
    const createdGroups = await createdResponse.json() as HostGroupRow[];
    const created = createdGroups.find((group) => group.name === groupName);
    expect(created).toBeTruthy();
    expect(created!.color).toBe("iris");
    groupId = created!.id;

    await manage.getByLabel(`Name for ${groupName}`).fill(editedName);
    await manage.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Host group updated")).toBeVisible();
    await expect.poll(async () => {
      const response = await page.request.get("/api/host-groups");
      const rows = await response.json() as HostGroupRow[];
      return rows.find((group) => group.id === groupId)?.name ?? null;
    }).toBe(editedName);

    await manage.getByLabel(`Name for ${editedName}`).fill(groupName);
    await manage.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(async () => {
      const response = await page.request.get("/api/host-groups");
      const rows = await response.json() as HostGroupRow[];
      return rows.find((group) => group.id === groupId)?.name ?? null;
    }).toBe(groupName);
    await manage.getByRole("button", { name: "Close", exact: true }).click();
    await expect(manage).toBeHidden();

    await page.goto(`/hosts/${LOCAL_HOST_ID}`);
    const groupSelect = page.locator("#host-group-select");
    await expect(groupSelect).toBeVisible();
    await expect(page.locator("#host-group-select option", { hasText: groupName })).toHaveCount(1);
    await groupSelect.selectOption(groupId);
    await expect(page.getByText("Host group updated")).toBeVisible();
    await expect(page.locator(".chip").filter({ hasText: groupName }).first()).toBeVisible();
    await expect.poll(async () => {
      const response = await page.request.get(`/api/hosts/${LOCAL_HOST_ID}`);
      const host = await response.json() as {
        groupId: string | null;
        groupName: string | null;
        groupColor: string | null;
      };
      return `${host.groupId ?? "null"}:${host.groupName ?? "null"}:${host.groupColor ?? "null"}`;
    }).toBe(`${groupId}:${groupName}:iris`);

    const stacksResponse = await page.request.get("/api/stacks");
    expect(stacksResponse.status()).toBe(200);
    const allStacks = await stacksResponse.json() as Array<{ id: string; hostId: string }>;
    const localStacks = allStacks.filter((stack) => stack.hostId === LOCAL_HOST_ID);

    await page.goto("/stacks");
    await expect(page.getByRole("heading", { name: /^stacks$/i }).first()).toBeVisible();
    if (allStacks.length > 0) {
      const layout = page.getByRole("group", { name: "Stack layout" });
      await expect(layout).toBeVisible();
      const groupFilter = page.getByLabel("Filter stacks by group");
      await expect(groupFilter).toBeVisible();
      await expect(groupFilter.locator("option", { hasText: groupName })).toHaveCount(1);

      await layout.getByRole("button", { name: "Flat", exact: true }).click();
      await expect(layout.getByRole("button", { name: "Flat", exact: true })).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator(".stack-group-row")).toHaveCount(0);
      await layout.getByRole("button", { name: "Grouped", exact: true }).click();
      await expect(layout.getByRole("button", { name: "Grouped", exact: true })).toHaveAttribute("aria-pressed", "true");
      await expect(page.locator(".stack-group-row").first()).toBeVisible();

      if (localStacks.length > 0) {
        await expect(page.locator(".stack-group-row .group-section-name").filter({ hasText: groupName })).toBeVisible();
        await page.getByRole("button", { name: `Collapse ${groupName}`, exact: true }).click();
        await expect(page.getByRole("button", { name: `Expand ${groupName}`, exact: true })).toBeVisible();
        await expect.poll(async () => {
          const response = await page.request.get("/api/me");
          const me = await response.json() as { preferences?: { ui?: { collapsedStackGroups?: string[] } } };
          return (me.preferences?.ui?.collapsedStackGroups ?? []).includes(groupId!);
        }).toBe(true);
        const groupBody = page.locator("tbody.stacks-group-tbody").filter({
          has: page.locator(".group-section-name", { hasText: groupName }),
        });
        await expect(groupBody.locator("tr:not(.stack-group-row)")).toHaveCount(0);
        await page.getByRole("button", { name: `Expand ${groupName}`, exact: true }).click();
        await expect(page.getByRole("button", { name: `Collapse ${groupName}`, exact: true })).toBeVisible();
        await expect.poll(async () => {
          const response = await page.request.get("/api/me");
          const me = await response.json() as { preferences?: { ui?: { collapsedStackGroups?: string[] } } };
          return (me.preferences?.ui?.collapsedStackGroups ?? []).includes(groupId!);
        }).toBe(false);
      } else {
        // No stacks are indexed on the local host, so the named group has no
        // stack section. Exercise collapse persistence on a rendered section.
        const fallbackCollapse = page.locator(".stack-group-row button[aria-label^='Collapse ']").first();
        if (await fallbackCollapse.count() > 0) {
          const label = await fallbackCollapse.getAttribute("aria-label");
          const fallbackName = label?.replace(/^Collapse /, "") ?? "";
          const fallbackId = fallbackName === "Ungrouped" ? "ungrouped" : (groupId ?? "");
          await fallbackCollapse.click();
          await expect(page.getByRole("button", { name: `Expand ${fallbackName}`, exact: true })).toBeVisible();
          await expect.poll(async () => {
            const response = await page.request.get("/api/me");
            const me = await response.json() as { preferences?: { ui?: { collapsedStackGroups?: string[] } } };
            return (me.preferences?.ui?.collapsedStackGroups ?? []).includes(fallbackId);
          }).toBe(true);
          await page.getByRole("button", { name: `Expand ${fallbackName}`, exact: true }).click();
          await expect.poll(async () => {
            const response = await page.request.get("/api/me");
            const me = await response.json() as { preferences?: { ui?: { collapsedStackGroups?: string[] } } };
            return (me.preferences?.ui?.collapsedStackGroups ?? []).includes(fallbackId);
          }).toBe(false);
        }
      }
    } else {
      await expect(page.getByText("No stacks yet")).toBeVisible();
    }

    await page.goto("/");
    await expect(page.getByRole("heading", { name: /overview/i }).first()).toBeVisible();
    const fleetPanel = page.locator("section.panel").filter({
      has: page.locator("h3", { hasText: /^Fleet health$/ }),
    });
    await expect(
      fleetPanel.locator(".dashboard-group-header .group-section-name").filter({ hasText: groupName }),
    ).toBeVisible();
    await expect(fleetPanel.getByRole("link", { name: "core", exact: true }).first()).toBeVisible();
    const dashboardResponse = await page.request.get("/api/dashboard");
    expect(dashboardResponse.status()).toBe(200);
    const dashboard = await dashboardResponse.json() as { recentStacks?: unknown[] };
    if ((dashboard.recentStacks?.length ?? 0) > 0) {
      const recentPanel = page.locator("section.panel").filter({
        has: page.locator("h3", { hasText: /^Recent stacks$/ }),
      });
      await expect(recentPanel.locator(".dashboard-group-header .group-section-name").first()).toBeVisible();
    }

    await page.goto("/hosts");
    await expect(page.getByRole("heading", { name: /^hosts$/i }).first()).toBeVisible();
    const hostsSection = page.locator("section.group-section").filter({
      has: page.locator(".group-section-name", { hasText: groupName }),
    });
    await expect(hostsSection).toBeVisible();
    let actionRequests = 0;
    const onRequest = (request: Request) => {
      if (/\/api\/host-groups\/.+\/actions$/.test(request.url())) actionRequests += 1;
    };
    page.on("request", onRequest);
    await hostsSection.getByRole("button", { name: `${groupName} actions`, exact: true }).click();
    const actionsDialog = page.getByRole("dialog", { name: `${groupName} actions` });
    await expect(actionsDialog).toBeVisible();
    for (const action of ["start", "restart", "stop", "update"]) {
      await expect(actionsDialog.locator(`button[data-action="${action}"]`)).toBeVisible();
    }
    await actionsDialog.locator('button[data-action="stop"]').click();
    await expect(actionsDialog).toContainText("This stops");
    await expect(actionsDialog).toContainText(
      "Running containers will be stopped and stay stopped until you start them again.",
    );
    await actionsDialog.getByRole("button", { name: "Back", exact: true }).click();
    await expect(actionsDialog.locator('button[data-action="start"]')).toBeVisible();
    await actionsDialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(actionsDialog).toBeHidden();
    page.off("request", onRequest);
    expect(actionRequests).toBe(0);

    const impactResponse = await page.request.get(`/api/host-groups/${groupId}/impact`);
    expect(impactResponse.status()).toBe(200);
    const impact = await impactResponse.json() as {
      hosts: number;
      stacks: number;
      tasks: number;
      keys: number;
      registryCredentials: number;
      users: number;
    };
    await page.getByRole("button", { name: "Manage groups" }).click();
    const manageAgain = page.getByRole("dialog", { name: "Manage host groups" });
    await expect(manageAgain).toBeVisible();
    await manageAgain.getByRole("button", { name: `Delete ${groupName}`, exact: true }).click();
    const deleteDialog = page.getByRole("dialog", { name: `Delete ${groupName}`, exact: true });
    await expect(deleteDialog).toBeVisible();
    const impactList = deleteDialog.locator("dl.kv");
    await expect(impactList).toContainText(
      `${impact.hosts} host${impact.hosts === 1 ? "" : "s"} move to Ungrouped`,
    );
    await expect(impactList).toContainText(
      `${impact.stacks} stack${impact.stacks === 1 ? "" : "s"} stay in place and become Ungrouped`,
    );
    await expect(impactList).toContainText(
      `${impact.tasks} task${impact.tasks === 1 ? "" : "s"} lose this group as a target`,
    );
    await expect(impactList).toContainText(
      `${impact.keys} API key${impact.keys === 1 ? "" : "s"} lose this group scope`,
    );
    await expect(impactList).toContainText(
      `${impact.registryCredentials} registry credential${impact.registryCredentials === 1 ? "" : "s"} lose this group scope`,
    );
    await expect(impactList).toContainText(
      `${impact.users} user grant${impact.users === 1 ? "" : "s"} lose this group scope`,
    );
    await deleteDialog.getByRole("button", { name: "Delete group", exact: true }).click();
    await expect(page.getByText("Host group deleted")).toBeVisible();
    await expect(deleteDialog).toBeHidden();
    await expect(manageAgain.getByLabel(`Name for ${groupName}`)).toHaveCount(0);
    await manageAgain.getByRole("button", { name: "Close", exact: true }).click();
    await expect(manageAgain).toBeHidden();

    const remainingGroups = await (await page.request.get("/api/host-groups")).json() as HostGroupRow[];
    expect(remainingGroups.some((group) => group.id === created!.id)).toBe(false);
    await expect.poll(async () => {
      const response = await page.request.get(`/api/hosts/${LOCAL_HOST_ID}`);
      const host = await response.json() as { groupId: string | null; groupName: string | null };
      return `${host.groupId ?? "null"}:${host.groupName ?? "null"}`;
    }).toBe("null:null");
    if (localStacks.length > 0) {
      const refreshedStacks = await (await page.request.get("/api/stacks")).json() as Array<{
        hostId: string;
        groupId?: string | null;
        groupName?: string | null;
      }>;
      for (const stack of refreshedStacks.filter((entry) => entry.hostId === LOCAL_HOST_ID)) {
        expect(stack.groupId ?? null).toBeNull();
        expect(stack.groupName ?? null).toBeNull();
      }
    }
    await page.goto("/hosts");
    await expect(
      page.locator(".host-card").filter({ hasText: "core" }).first().locator(".chip").first(),
    ).toContainText("Ungrouped");
  } finally {
    await resetAdminPreferences(page.request);
    await unassignHost(page.request);
    if (groupId) await deleteGroupById(page.request, groupId);
    await deleteGroupsByName(page.request, [groupName, editedName]);
    await cleanupE2EGroups(page.request);
  }
});

test("finds a container from search or jump and opens its logs", async ({ page }) => {
  test.setTimeout(60_000);
  await login(page);
  const sourcesResponse = await page.request.get("/api/logs/sources");
  expect(sourcesResponse.status()).toBe(200);
  const sources = await sourcesResponse.json() as Array<{
    id: string;
    name: string;
    image: string;
    service: string | null;
    hostId: string;
    hostName: string;
  }>;
  if (sources.length === 0) {
    test.skip(true, "No container log sources are available.");
    return;
  }
  const source = sources.find((entry) => entry.name.trim().length > 0) ?? sources[0];
  const containerName = (source.name || source.service || source.image || "").replace(/^\//, "").trim();
  expect(containerName.length).toBeGreaterThan(0);
  const token = containerName.length >= 3
    ? containerName
    : (source.service || source.image.split(/[:@]/)[0] || containerName).replace(/^\//, "");

  await page.getByRole("button", { name: "Search or jump" }).click();
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette).toBeVisible();
  await palette.locator(".command-input").fill(token);
  await expect(
    palette.locator(".command-group").filter({ hasText: /^Containers$/ }),
  ).toBeVisible({ timeout: 15_000 });

  const items = palette.locator(".command-list > *");
  let inContainers = false;
  let clicked = false;
  const count = await items.count();
  for (let index = 0; index < count; index += 1) {
    const item = items.nth(index);
    const className = (await item.getAttribute("class")) ?? "";
    if (className.includes("command-group")) {
      inContainers = ((await item.textContent()) ?? "").trim() === "Containers";
      continue;
    }
    if (!inContainers || !className.includes("command-item")) continue;
    const text = (await item.textContent()) ?? "";
    if (text.toLowerCase().includes(containerName.toLowerCase())) {
      await item.click();
      clicked = true;
      break;
    }
  }
  expect(clicked).toBe(true);

  await page.waitForURL(/\/logs\?/);
  const url = new URL(page.url());
  expect(url.pathname).toBe("/logs");
  expect(url.searchParams.get("container")).toBe(source.id);
  expect(url.searchParams.get("host")).toBe(source.hostId);
  await expect(page.locator(".log-source-title").first()).toContainText(containerName, { timeout: 15_000 });
});

test("restricts a user to a host group and serves only granted hosts", async ({ page, browser }) => {
  test.setTimeout(120_000);
  await login(page);
  await cleanupE2EGroups(page.request);
  await unassignHost(page.request);
  const stamp = Date.now();
  const groupName = `E2E Grants ${stamp}`;
  const emptyGroupName = `E2E Empty ${stamp}`;
  const email = `e2e-grants-${stamp}@cetus.local`;
  const password = "e2e-grants-pass-123";
  const userName = "E2E Grants User";
  let groupId: string | null = null;
  let emptyGroupId: string | null = null;
  let userId: string | null = null;
  try {
    const groupResponse = await page.request.post("/api/host-groups", {
      data: { name: groupName, color: "ember" },
    });
    expect(groupResponse.status()).toBe(200);
    groupId = (await groupResponse.json() as HostGroupRow).id;
    const emptyResponse = await page.request.post("/api/host-groups", {
      data: { name: emptyGroupName, color: "kelp" },
    });
    expect(emptyResponse.status()).toBe(200);
    emptyGroupId = (await emptyResponse.json() as HostGroupRow).id;
    const assignResponse = await page.request.patch(`/api/hosts/${LOCAL_HOST_ID}`, {
      data: { groupId },
    });
    expect(assignResponse.status()).toBe(200);

    const userResponse = await page.request.post("/api/users", {
      data: { email, name: userName, password, role: "viewer" },
    });
    expect(userResponse.status()).toBe(200);
    userId = (await userResponse.json() as { id: string }).id;

    await page.goto("/settings");
    const settingsNav = page.getByRole("navigation", { name: "Settings sections" });
    await settingsNav.getByRole("button", { name: "Users & invites" }).click();
    const usersTable = page.getByRole("table", { name: "Instance users" });
    const row = usersTable.locator("tbody tr").filter({ hasText: email });
    await expect(row).toBeVisible();
    await expect(row.getByRole("cell", { name: "Full fleet", exact: true })).toBeVisible();
    await row.getByRole("button", { name: `Edit ${userName}` }).click();
    const editDialog = page.getByRole("dialog", { name: "Edit user" });
    await expect(editDialog).toBeVisible();
    await expect(editDialog.getByText("Host groups", { exact: true })).toBeVisible();
    await expect(editDialog.getByText("Hosts", { exact: true })).toBeVisible();
    await expect(editDialog.getByText("Stacks", { exact: true })).toBeVisible();
    const groupLabel = editDialog.locator("label").filter({ hasText: groupName }).first();
    await expect(groupLabel).toBeVisible();
    await groupLabel.getByRole("checkbox").check();
    await editDialog.getByRole("button", { name: "Save access", exact: true }).click();
    await expect(page.getByText("Access updated")).toBeVisible();
    await expect(editDialog.getByText("Limited to selected targets")).toBeVisible();
    await expect.poll(async () => {
      const response = await page.request.get("/api/users");
      const users = await response.json() as Array<{
        id: string;
        grants?: { hostIds: string[]; stackIds: string[]; groupIds: string[]; restricted: boolean };
      }>;
      const grants = users.find((entry) => entry.id === userId)?.grants;
      return grants ? JSON.stringify(grants) : "missing";
    }).toBe(JSON.stringify({ hostIds: [], stackIds: [], groupIds: [groupId], restricted: true }));
    await editDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(editDialog).toBeHidden();
    await expect(row.getByText("Limited", { exact: true })).toBeVisible();
    await expect(row).toContainText(groupName);

    const baseURL = new URL(page.url()).origin;
    const userContext = await browser.newContext({ baseURL });
    const userPage = await userContext.newPage();
    try {
      await signIn(userPage, email, password);
      const hostsResponse = await userPage.request.get(`${baseURL}/api/hosts`);
      expect(hostsResponse.status()).toBe(200);
      const allowedHosts = await hostsResponse.json() as Array<{ id: string }>;
      expect(allowedHosts.map((host) => host.id)).toEqual([LOCAL_HOST_ID]);
      const groupsResponse = await userPage.request.get(`${baseURL}/api/host-groups`);
      expect(groupsResponse.status()).toBe(200);
      const visibleGroups = await groupsResponse.json() as Array<{ id: string }>;
      expect(visibleGroups.map((group) => group.id)).toContain(groupId);
      expect(visibleGroups.map((group) => group.id)).not.toContain(emptyGroupId);
    } finally {
      await userContext.close();
    }
  } finally {
    if (userId) {
      await page.request.delete(`/api/users/${userId}`).catch(() => null);
    }
    if (groupId) await deleteGroupById(page.request, groupId);
    if (emptyGroupId) await deleteGroupById(page.request, emptyGroupId);
    await deleteGroupsByName(page.request, [groupName, emptyGroupName]);
    await unassignHost(page.request);
    await cleanupE2EGroups(page.request);
  }
});

test("keeps grouped hosts and stacks within mobile width", async ({ page }) => {
  test.setTimeout(90_000);
  await login(page);
  await cleanupE2EGroups(page.request);
  await unassignHost(page.request);
  const stamp = Date.now();
  const groupName = `E2E Mobile Group ${stamp}`;
  let groupId: string | null = null;
  const assignedOriginals = new Map<string, string | null>();
  try {
    const hostsResponse = await page.request.get("/api/hosts");
    expect(hostsResponse.status()).toBe(200);
    const hosts = await hostsResponse.json() as Array<{ id: string; groupId?: string | null }>;
    const stacksResponse = await page.request.get("/api/stacks");
    expect(stacksResponse.status()).toBe(200);
    const stacks = await stacksResponse.json() as Array<{ id: string; hostId: string }>;
    const groupResponse = await page.request.post("/api/host-groups", {
      data: { name: groupName, color: "glacier" },
    });
    expect(groupResponse.status()).toBe(200);
    groupId = (await groupResponse.json() as HostGroupRow).id;

    const hostIds = new Set<string>([LOCAL_HOST_ID]);
    for (const stack of stacks) {
      if (hosts.some((host) => host.id === stack.hostId)) hostIds.add(stack.hostId);
    }
    for (const hostId of hostIds) {
      assignedOriginals.set(hostId, hosts.find((host) => host.id === hostId)?.groupId ?? null);
      const assignResponse = await page.request.patch(`/api/hosts/${hostId}`, {
        data: { groupId },
      });
      expect(assignResponse.status()).toBe(200);
    }
    const groupedStacks = await (await page.request.get("/api/stacks")).json() as Array<{
      groupId?: string | null;
    }>;
    const hasGroupedStacks = groupedStacks.some((stack) => stack.groupId === groupId);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/hosts");
    await expect(page.getByRole("heading", { name: /^hosts$/i }).first()).toBeVisible();
    await expect(
      page.locator("section.group-section .group-section-name").filter({ hasText: groupName }),
    ).toBeVisible();
    const hostsOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(hostsOverflow).toBeLessThanOrEqual(1);

    await page.goto("/stacks");
    await expect(page.getByRole("heading", { name: /^stacks$/i }).first()).toBeVisible();
    if (hasGroupedStacks) {
      await expect(
        page.locator(".stack-group-row .group-section-name").filter({ hasText: groupName }),
      ).toBeVisible();
    }
    const stacksOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(stacksOverflow).toBeLessThanOrEqual(1);
  } finally {
    await page.setViewportSize({ width: 1280, height: 720 });
    if (groupId) await deleteGroupById(page.request, groupId);
    await deleteGroupsByName(page.request, [groupName]);
    for (const [hostId, originalGroupId] of assignedOriginals) {
      try {
        if (originalGroupId) {
          await page.request.patch(`/api/hosts/${hostId}`, { data: { groupId: originalGroupId } });
        } else {
          await page.request.patch(`/api/hosts/${hostId}`, { data: { groupId: null } });
        }
      } catch {
        // Best effort restore.
      }
    }
    await cleanupE2EGroups(page.request);
  }
});

test("scopes a registry credential to a host group", async ({ page }) => {
  test.setTimeout(90_000);
  await login(page);
  await cleanupE2EGroups(page.request);
  await unassignHost(page.request);
  const stamp = Date.now();
  const groupName = `E2E Registry Group ${stamp}`;
  const registry = `e2e-group-${stamp}.example.com`;
  let groupId: string | null = null;
  let credentialId: string | null = null;
  try {
    const groupResponse = await page.request.post("/api/host-groups", {
      data: { name: groupName, color: "bloom" },
    });
    expect(groupResponse.status()).toBe(200);
    groupId = (await groupResponse.json() as HostGroupRow).id;
    const assignResponse = await page.request.patch(`/api/hosts/${LOCAL_HOST_ID}`, {
      data: { groupId },
    });
    expect(assignResponse.status()).toBe(200);

    const createdResponse = await page.request.post("/api/registries", {
      data: {
        registry,
        username: "e2e-user",
        secret: "e2e-registry-secret",
        hostIds: [],
        groupIds: [groupId],
      },
    });
    expect(createdResponse.status()).toBe(200);
    const credential = await createdResponse.json() as {
      id: string;
      groupIds: string[];
      groups: Array<{ id: string; name: string; color: string }>;
      hosts: Array<{ id: string }>;
    };
    credentialId = credential.id;
    expect(JSON.stringify(credential)).not.toContain("e2e-registry-secret");
    expect(credential.groupIds).toEqual([groupId]);
    expect(credential.groups).toEqual([{ id: groupId, name: groupName, color: "bloom" }]);
    expect(credential.hosts.map((host) => host.id)).toEqual([LOCAL_HOST_ID]);

    const duplicateResponse = await page.request.post("/api/registries", {
      data: {
        registry,
        username: "other",
        secret: "other-secret",
        hostIds: [LOCAL_HOST_ID],
      },
    });
    expect(duplicateResponse.status()).toBe(422);
    expect((await duplicateResponse.json()).code).toBe("registry_host_conflict");

    await page.goto("/settings");
    await page.getByRole("navigation", { name: "Settings sections" }).getByRole("button", {
      name: "Registries",
    }).click();
    await expect(page.getByRole("cell", { name: registry, exact: true })).toBeVisible();
    const credentialRow = page.locator("tr").filter({ hasText: registry });
    await expect(credentialRow).toContainText(groupName);

    const removedResponse = await page.request.delete(`/api/registries/${credentialId}`);
    expect(removedResponse.status()).toBe(200);
    credentialId = null;
    const remaining = await (await page.request.get("/api/registries")).json() as Array<{ id: string }>;
    expect(remaining.some((entry) => entry.id === credential.id)).toBe(false);
  } finally {
    if (credentialId) {
      await page.request.delete(`/api/registries/${credentialId}`).catch(() => null);
    }
    if (groupId) await deleteGroupById(page.request, groupId);
    await deleteGroupsByName(page.request, [groupName]);
    await unassignHost(page.request);
    await cleanupE2EGroups(page.request);
  }
});

test("keeps the registry credential dialog footer visible with tall content", async ({ page }) => {
  test.setTimeout(90_000);
  await login(page);
  await cleanupE2EGroups(page.request);
  const stamp = Date.now();
  const groupPrefix = `E2E Registry Dialog ${stamp}`;
  const registry = `e2e-dialog-${stamp}.example.com`;
  const groupIds: string[] = [];
  let credentialId: string | null = null;
  try {
    const hostsResponse = await page.request.get("/api/hosts");
    expect(hostsResponse.status()).toBe(200);
    const hosts = await hostsResponse.json() as Array<{ id: string; kind: string }>;
    const localHost = hosts.find((host) => host.kind === "local") ?? hosts[0];
    expect(localHost).toBeTruthy();

    for (let index = 1; index <= 8; index += 1) {
      const groupResponse = await page.request.post("/api/host-groups", {
        data: { name: `${groupPrefix} ${String(index).padStart(2, "0")}`, color: "bloom" },
      });
      expect(groupResponse.status()).toBe(200);
      groupIds.push((await groupResponse.json() as HostGroupRow).id);
    }

    const createdResponse = await page.request.post("/api/registries", {
      data: {
        registry,
        username: "e2e-user",
        secret: "e2e-registry-secret",
        hostIds: [localHost.id],
        groupIds,
      },
    });
    expect(createdResponse.status()).toBe(200);
    credentialId = (await createdResponse.json() as { id: string }).id;

    await page.goto("/settings?tab=registries");
    const row = page.locator("tr").filter({ hasText: registry });
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: `Edit ${registry}` }).click();
    const dialog = page.getByRole("dialog", { name: "Edit registry credential" });
    await expect(dialog).toBeVisible();
    const body = dialog.locator(".dialog-body");
    const save = dialog.getByRole("button", { name: "Save credential", exact: true });
    const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
    await expect(dialog.getByText(`${groupPrefix} 01`, { exact: true })).toBeVisible();
    await expect(dialog.getByRole("switch", { name: "Enabled" })).toBeAttached();

    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      await expect(dialog).toBeVisible();

      const layout = await dialog.evaluate((element) => {
        const dialogRect = element.getBoundingClientRect();
        const bodyElement = element.querySelector<HTMLElement>(".dialog-body");
        const footerElement = element.querySelector<HTMLElement>(".dialog-footer");
        const footerRect = footerElement?.getBoundingClientRect();
        if (!bodyElement || !footerRect) throw new Error("Dialog body or footer missing");
        bodyElement.scrollTop = 0;
        const maxScroll = bodyElement.scrollHeight - bodyElement.clientHeight;
        bodyElement.scrollTop = maxScroll;
        const switchElement = bodyElement.querySelector<HTMLElement>('[role="switch"][aria-label="Enabled"]');
        const switchRect = switchElement?.getBoundingClientRect();
        const bodyRect = bodyElement.getBoundingClientRect();
        const result = {
          dialogTop: dialogRect.top,
          dialogBottom: dialogRect.bottom,
          footerTop: footerRect.top,
          footerBottom: footerRect.bottom,
          viewportHeight: window.innerHeight,
          bodyClientHeight: bodyElement.clientHeight,
          bodyScrollHeight: bodyElement.scrollHeight,
          bodyScrollTop: bodyElement.scrollTop,
          maxScroll,
          enabledVisible: Boolean(
            switchRect
            && switchRect.top >= bodyRect.top
            && switchRect.bottom <= bodyRect.bottom,
          ),
        };
        bodyElement.scrollTop = 0;
        return result;
      });
      expect(layout.dialogTop).toBeGreaterThanOrEqual(0);
      expect(layout.dialogBottom).toBeLessThanOrEqual(layout.viewportHeight);
      expect(layout.footerTop).toBeGreaterThanOrEqual(layout.dialogTop);
      expect(layout.footerBottom).toBeLessThanOrEqual(layout.dialogBottom);
      expect(layout.bodyScrollHeight).toBeGreaterThan(layout.bodyClientHeight);
      expect(layout.maxScroll).toBeGreaterThan(0);
      expect(layout.bodyScrollTop).toBeGreaterThan(0);
      expect(layout.enabledVisible).toBe(true);

      await expect(save).toBeInViewport({ ratio: 1 });
      await expect(cancel).toBeInViewport({ ratio: 1 });
      await save.click({ trial: true });
      await cancel.click({ trial: true });
    }

    const groupList = dialog.locator(".surface-soft").last();
    const groupListScrollable = await groupList.evaluate((element) => {
      const scrollable = getComputedStyle(element).overflowY === "auto"
        && element.scrollHeight > element.clientHeight;
      element.scrollTop = 60;
      return scrollable && element.scrollTop > 0;
    });
    expect(groupListScrollable).toBe(true);

    await cancel.click();
    await expect(dialog).toBeHidden();
  } finally {
    if (credentialId) {
      await page.request.delete(`/api/registries/${credentialId}`).catch(() => null);
    }
    for (const groupId of groupIds) {
      await deleteGroupById(page.request, groupId);
    }
    await cleanupE2EGroups(page.request);
  }
});

test("scopes an API key to a host group and resolves membership live", async ({ page }) => {
  test.setTimeout(90_000);
  await login(page);
  await cleanupE2EGroups(page.request);
  await unassignHost(page.request);
  const stamp = Date.now();
  const groupName = `E2E Key Group ${stamp}`;
  let groupId: string | null = null;
  let keyId: string | null = null;
  try {
    const groupResponse = await page.request.post("/api/host-groups", {
      data: { name: groupName, color: "abyss" },
    });
    expect(groupResponse.status()).toBe(200);
    groupId = (await groupResponse.json() as HostGroupRow).id;
    const assignResponse = await page.request.patch(`/api/hosts/${LOCAL_HOST_ID}`, {
      data: { groupId },
    });
    expect(assignResponse.status()).toBe(200);

    const keyResponse = await page.request.post("/api/keys", {
      data: {
        name: `e2e-group-key-${stamp}`,
        scopes: ["mcp:read", "hosts:read", "stacks:read", "logs:read"],
        groupIds: [groupId],
      },
    });
    expect(keyResponse.status()).toBe(200);
    const key = await keyResponse.json() as { summary: { id: string; groupIds: string[] }; secret: string };
    keyId = key.summary.id;
    expect(key.summary.groupIds).toEqual([groupId]);
    expect(key.secret).toMatch(/^cetus_/);

    const callListHosts = async () => {
      const response = await page.request.post("/mcp", {
        headers: { Authorization: `Bearer ${key.secret}` },
        data: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_hosts", arguments: {} },
        },
      });
      expect(response.status()).toBe(200);
      const payload = await response.json() as {
        result?: {
          structuredContent?: { result?: Array<{ id: string }> };
          content?: Array<{ text: string }>;
        };
      };
      if (Array.isArray(payload.result?.structuredContent?.result)) {
        return payload.result!.structuredContent!.result as Array<{ id: string }>;
      }
      return JSON.parse(payload.result?.content?.[0]?.text ?? "[]") as Array<{ id: string }>;
    };

    const scopedHosts = await callListHosts();
    expect(scopedHosts.map((host) => host.id)).toEqual([LOCAL_HOST_ID]);

    const unassignResponse = await page.request.patch(`/api/hosts/${LOCAL_HOST_ID}`, {
      data: { groupId: null },
    });
    expect(unassignResponse.status()).toBe(200);
    const afterUnassign = await callListHosts();
    expect(afterUnassign.map((host) => host.id)).toEqual([]);
  } finally {
    await unassignHost(page.request);
    if (keyId) {
      await page.request.delete(`/api/keys/${keyId}`).catch(() => null);
      await page.request.delete(`/api/keys/${keyId}/permanent`).catch(() => null);
    }
    if (groupId) await deleteGroupById(page.request, groupId);
    await deleteGroupsByName(page.request, [groupName]);
    await cleanupE2EGroups(page.request);
  }
});

test("enrollment names are manager-owned and snippets omit CETUS_WORKER_NAME", async ({ page }) => {
  test.setTimeout(90_000);
  await login(page);
  const stamp = Date.now();
  const trimmedName = `e2e-enroll-${stamp}`;
  const editedName = `e2e-enroll-edited-${stamp}`;
  const patternConsoleErrors: string[] = [];
  page.on("console", (message) => {
    const text = message.text();
    if (/invalid regular expression|syntaxerror|pattern/i.test(text)) patternConsoleErrors.push(text);
  });
  await page.goto("/hosts/enroll");
  await expect(page.getByRole("heading", { name: "Add a worker" })).toBeVisible();
  await expect(page.getByText("Saved on the enrollment token")).toBeVisible();
  const nameInput = page.getByLabel("Worker name");
  await expect(nameInput).toHaveAttribute("required", "");
  const pattern = await nameInput.getAttribute("pattern");
  expect(pattern).toBeTruthy();
  const validPattern = await nameInput.evaluate((element) => {
    const raw = element.getAttribute("pattern") ?? "";
    try {
      new RegExp(raw, "v");
      return true;
    } catch {
      return false;
    }
  });
  expect(validPattern).toBe(true);
  await nameInput.fill("invalid name");
  expect(await nameInput.evaluate((element) => (element as HTMLInputElement).validity.patternMismatch)).toBe(true);
  await nameInput.fill(trimmedName);
  expect(await nameInput.evaluate((element) => (element as HTMLInputElement).validity.patternMismatch)).toBe(false);

  const enrollResponsePromise = page.waitForResponse((response) =>
    response.url().endsWith("/api/hosts/enroll") && response.request().method() === "POST"
  );
  await page.getByRole("button", { name: "Create enrollment token" }).click();
  const enrollResponse = await enrollResponsePromise;
  expect(enrollResponse.status()).toBe(200);
  const created = await enrollResponse.json() as { token: string };
  await expect(page.getByText("ready", { exact: true })).toBeVisible();
  await expect(page.getByText(`Worker name: ${trimmedName}`)).toBeVisible();
  await expect(page.getByText("Host group: Ungrouped")).toBeVisible();
  const snippets = page.locator("pre");
  await expect(snippets).toHaveCount(2);
  const snippetsBeforeEdit = await snippets.allTextContents();
  expect(snippetsBeforeEdit[0]).toContain(`CETUS_ENROLL_TOKEN=${created.token}`);
  expect(snippetsBeforeEdit[1]).toContain(`CETUS_ENROLL_TOKEN: ${created.token}`);
  for (const text of snippetsBeforeEdit) {
    expect(text).not.toContain("CETUS_WORKER_NAME");
    expect(text).not.toContain(trimmedName);
  }

  await nameInput.fill(editedName);
  await expect(page.getByText(`Worker name: ${trimmedName}`)).toBeVisible();
  await expect(page.getByText(`Host group: Ungrouped`)).toBeVisible();
  await expect(page.getByRole("alert").filter({
    hasText: `The current token is bound to ${trimmedName}. Create a new token to use ${editedName}.`,
  })).toBeVisible();
  await expect(page.getByRole("alert").filter({
    hasText: `This token is still bound to ${trimmedName}. Create a new token to use ${editedName}.`,
  })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create new token" })).toBeVisible();
  const snippetsAfterEdit = await snippets.allTextContents();
  expect(snippetsAfterEdit).toEqual(snippetsBeforeEdit);
  for (const text of snippetsAfterEdit) {
    expect(text).toContain("CETUS_ENROLL_TOKEN");
    expect(text).not.toContain("CETUS_WORKER_NAME");
  }
  expect(patternConsoleErrors).toEqual([]);

  const openapiResponse = await page.request.get("/api/openapi.json");
  expect(openapiResponse.status()).toBe(200);
  const openapi = await openapiResponse.json() as {
    paths: Record<string, {
      post?: { requestBody?: { content?: Record<string, { schema?: { required?: string[]; properties?: Record<string, unknown> } }> } };
      patch?: { requestBody?: { content?: Record<string, { schema?: { required?: string[]; properties?: Record<string, unknown> } }> } };
    }>;
  };
  const enrollSchema = openapi.paths["/api/hosts/enroll"]?.post?.requestBody?.content?.["application/json"]?.schema;
  expect(enrollSchema?.required).toEqual(["name"]);
  expect(enrollSchema?.properties).toEqual({
    name: { type: "string" },
    groupId: { type: ["string", "null"] },
  });
  const patchSchema = openapi.paths["/api/hosts/{id}"]?.patch?.requestBody?.content?.["application/json"]?.schema;
  expect(patchSchema?.required).toBeUndefined();
  expect(patchSchema?.properties).toEqual({
    name: { type: "string" },
    groupId: { type: ["string", "null"] },
  });

  const missingBody = await page.request.post("/api/hosts/enroll");
  expect(missingBody.status()).toBe(422);
  expect((await missingBody.json() as { code: string }).code).toBe("validation_error");
  for (const data of [{}, { name: 42 }, { name: null }, { name: ["bad"] }]) {
    const invalid = await page.request.post("/api/hosts/enroll", { data });
    expect(invalid.status()).toBe(422);
    expect((await invalid.json() as { code: string }).code).toBe("validation_error");
  }
  for (const [index, groupId] of [["x"], []].entries()) {
    const invalid = await page.request.post("/api/hosts/enroll", {
      data: { name: `e2e-enroll-invalid-${stamp}-${index}`, groupId },
    });
    expect(invalid.status()).toBe(422);
    expect((await invalid.json() as { code: string }).code).toBe("validation_error");
  }
  for (const name of ["   ", "x".repeat(81), "bad\nname", "bad\tname", "bad\u0000name"]) {
    const invalid = await page.request.post("/api/hosts/enroll", { data: { name } });
    expect(invalid.status()).toBe(422);
    expect((await invalid.json() as { code: string }).code).toBe("host_name_invalid");
  }

  const apiName = `e2e-enroll-api-${stamp}`;
  const enroll = await page.request.post("/api/hosts/enroll", { data: { name: `  ${apiName}  ` } });
  expect(enroll.status()).toBe(200);
  const audit = await page.request.get("/api/audit?limit=100");
  const entries = await audit.json() as Array<{ action: string; metadata?: Record<string, unknown> | null }>;
  expect(entries.some((entry) => entry.action === "host.enroll" && entry.metadata?.name === apiName)).toBe(true);
});

test("renames hosts from Hosts and HostDetail, validates PATCH, and exposes MCP rename_host", async ({ page }) => {
  test.setTimeout(120_000);
  await login(page);
  const originalResponse = await page.request.get(`/api/hosts/${LOCAL_HOST_ID}`);
  expect(originalResponse.status()).toBe(200);
  const original = await originalResponse.json() as { name: string; slug: string; groupId: string | null };
  const stamp = Date.now();
  const suffix = `e2e-rename-${stamp}`;
  const groupName = `E2E Rename Group ${stamp}`;
  let groupId: string | null = null;
  let keyId: string | null = null;
  let restrictedGroupId: string | null = null;
  let restrictedKeyId: string | null = null;
  try {
    const auditBefore = await (await page.request.get("/api/audit?limit=200")).json() as Array<{
      action: string;
      resourceId?: string | null;
    }>;
    const baselineRenames = auditBefore.filter((entry) =>
      entry.action === "host.rename" && entry.resourceId === LOCAL_HOST_ID
    ).length;

    const groupResponse = await page.request.post("/api/host-groups", {
      data: { name: groupName, color: "iris" },
    });
    expect(groupResponse.status()).toBe(200);
    groupId = (await groupResponse.json() as HostGroupRow).id;
    const assign = await page.request.patch(`/api/hosts/${LOCAL_HOST_ID}`, { data: { groupId } });
    expect(assign.status()).toBe(200);
    expect((await assign.json() as { groupId: string | null }).groupId).toBe(groupId);

    for (const badGroupId of [[groupId], []]) {
      const invalidEnroll = await page.request.post("/api/hosts/enroll", {
        data: { name: `${suffix}-enroll-invalid`, groupId: badGroupId },
      });
      expect(invalidEnroll.status()).toBe(422);
      expect((await invalidEnroll.json() as { code: string }).code).toBe("validation_error");
    }
    const validEnroll = await page.request.post("/api/hosts/enroll", {
      data: { name: `  ${suffix}-enrolled  `, groupId },
    });
    expect(validEnroll.status()).toBe(200);

    for (const data of [
      { groupId: [groupId] },
      { groupId: [] },
      { name: 42 },
      { name: null },
      { name: ["bad"] },
    ]) {
      const invalid = await page.request.patch(`/api/hosts/${LOCAL_HOST_ID}`, { data });
      expect(invalid.status()).toBe(422);
      expect((await invalid.json() as { code: string }).code).toBe("validation_error");
    }
    const atomicInvalid = await page.request.patch(`/api/hosts/${LOCAL_HOST_ID}`, {
      data: { name: `${suffix}-atomic`, groupId: [groupId] },
    });
    expect(atomicInvalid.status()).toBe(422);
    expect((await atomicInvalid.json() as { code: string }).code).toBe("validation_error");

    const blank = await page.request.patch(`/api/hosts/${LOCAL_HOST_ID}`, {
      data: { name: "   ", groupId: null },
    });
    expect(blank.status()).toBe(422);
    expect((await blank.json() as { code: string }).code).toBe("host_name_invalid");
    const overlong = await page.request.patch(`/api/hosts/${LOCAL_HOST_ID}`, {
      data: { name: "x".repeat(81), groupId: null },
    });
    expect(overlong.status()).toBe(422);
    expect((await overlong.json() as { code: string }).code).toBe("host_name_invalid");
    const newline = await page.request.patch(`/api/hosts/${LOCAL_HOST_ID}`, {
      data: { name: "bad\nname", groupId: null },
    });
    expect(newline.status()).toBe(422);
    expect((await newline.json() as { code: string }).code).toBe("host_name_invalid");
    const empty = await page.request.patch(`/api/hosts/${LOCAL_HOST_ID}`, { data: {} });
    expect(empty.status()).toBe(422);
    expect((await empty.json() as { code: string }).code).toBe("host_update_invalid");
    const unchanged = await (await page.request.get(`/api/hosts/${LOCAL_HOST_ID}`)).json() as {
      name: string;
      slug: string;
      groupId: string | null;
    };
    expect(unchanged.name).toBe(original.name);
    expect(unchanged.slug).toBe(original.slug);
    expect(unchanged.groupId).toBe(groupId);

    const apiName = `${suffix}-api`;
    const renamed = await page.request.patch(`/api/hosts/${LOCAL_HOST_ID}`, {
      data: { name: `  ${apiName}  ` },
    });
    expect(renamed.status()).toBe(200);
    const renamedHost = await renamed.json() as { name: string; slug: string; groupId: string | null };
    expect(renamedHost.name).toBe(apiName);
    expect(renamedHost.slug).toBe(original.slug);
    expect(renamedHost.groupId).toBe(groupId);

    let audit = await (await page.request.get("/api/audit?limit=200")).json() as Array<{
      action: string;
      resourceId?: string | null;
      metadata?: Record<string, unknown> | null;
    }>;
    let renames = audit.filter((entry) =>
      entry.action === "host.rename" && entry.resourceId === LOCAL_HOST_ID
    );
    expect(renames.length).toBe(baselineRenames + 1);
    const renameEntry = renames.find((entry) => entry.metadata?.name === apiName);
    expect(renameEntry?.metadata?.previousName).toBe(original.name);

    const same = await page.request.patch(`/api/hosts/${LOCAL_HOST_ID}`, { data: { name: apiName } });
    expect(same.status()).toBe(200);
    audit = await (await page.request.get("/api/audit?limit=200")).json();
    renames = audit.filter((entry) =>
      entry.action === "host.rename" && entry.resourceId === LOCAL_HOST_ID
    );
    expect(renames.length).toBe(baselineRenames + 1);

    const uiName = `${suffix}-ui`;
    await page.goto("/hosts");
    await expect(page.getByRole("heading", { name: /^hosts$/i }).first()).toBeVisible();
    await page.getByRole("button", { name: `Rename ${apiName}`, exact: true }).click();
    const hostsDialog = page.getByRole("dialog", { name: "Rename host" });
    await expect(hostsDialog).toBeVisible();
    await expect(hostsDialog.getByLabel("Host name")).toHaveValue(apiName);
    await hostsDialog.getByLabel("Host name").fill("   ");
    await hostsDialog.getByRole("button", { name: "Rename host", exact: true }).click();
    await expect(hostsDialog.getByRole("alert")).toContainText("Host name is required");
    await hostsDialog.getByLabel("Host name").fill(uiName);
    await hostsDialog.getByRole("button", { name: "Rename host", exact: true }).click();
    await expect(page.getByText(`${apiName} is now ${uiName}.`)).toBeVisible();
    await expect(page.locator(".host-card").filter({ hasText: uiName }).first()).toBeVisible();

    const detailName = `${suffix}-detail`;
    await page.goto(`/hosts/${LOCAL_HOST_ID}`);
    await expect(page.getByRole("heading", { name: uiName, level: 2 })).toBeVisible();
    await page.getByRole("button", { name: `Rename ${uiName}`, exact: true }).click();
    const detailDialog = page.getByRole("dialog", { name: "Rename host" });
    await detailDialog.getByLabel("Host name").fill(detailName);
    await detailDialog.getByRole("button", { name: "Rename host", exact: true }).click();
    await expect(page.getByText(`${uiName} is now ${detailName}.`)).toBeVisible();
    await expect(page.getByRole("heading", { name: detailName, level: 2 })).toBeVisible();

    const keyResponse = await page.request.post("/api/keys", {
      data: {
        name: `e2e-rename-key-${stamp}`,
        scopes: ["mcp:read", "mcp:write", "hosts:read", "hosts:write"],
      },
    });
    expect(keyResponse.status()).toBe(200);
    const key = await keyResponse.json() as { summary: { id: string }; secret: string };
    keyId = key.summary.id;
    const mcpName = `${suffix}-mcp`;
    const mcpResponse = await page.request.post("/mcp", {
      headers: { Authorization: `Bearer ${key.secret}` },
      data: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "rename_host", arguments: { hostId: LOCAL_HOST_ID, name: mcpName } },
      },
    });
    expect(mcpResponse.status()).toBe(200);
    const mcpPayload = await mcpResponse.json() as {
      result?: {
        isError?: boolean;
        content?: Array<{ text?: string }>;
        structuredContent?: { result?: { name?: string; slug?: string } };
      };
    };
    expect(mcpPayload.result?.isError).toBeFalsy();
    const mcpResult = mcpPayload.result?.structuredContent?.result
      ?? JSON.parse(mcpPayload.result?.content?.[0]?.text ?? "{}");
    expect(mcpResult.name).toBe(mcpName);
    expect(mcpResult.slug).toBe(original.slug);
    const afterMcp = await (await page.request.get(`/api/hosts/${LOCAL_HOST_ID}`)).json() as { name: string };
    expect(afterMcp.name).toBe(mcpName);

    const restrictedGroupResponse = await page.request.post("/api/host-groups", {
      data: { name: `E2E Rename Restricted ${stamp}`, color: "kelp" },
    });
    expect(restrictedGroupResponse.status()).toBe(200);
    restrictedGroupId = (await restrictedGroupResponse.json() as HostGroupRow).id;
    const restrictedKeyResponse = await page.request.post("/api/keys", {
      data: {
        name: `e2e-rename-restricted-${stamp}`,
        scopes: ["mcp:read", "mcp:write", "hosts:read", "hosts:write"],
        groupIds: [restrictedGroupId],
      },
    });
    expect(restrictedKeyResponse.status()).toBe(200);
    const restrictedKey = await restrictedKeyResponse.json() as { summary: { id: string }; secret: string };
    restrictedKeyId = restrictedKey.summary.id;
    const restrictedCall = await page.request.post("/mcp", {
      headers: { Authorization: `Bearer ${restrictedKey.secret}` },
      data: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "rename_host", arguments: { hostId: LOCAL_HOST_ID, name: "denied" } },
      },
    });
    const restrictedPayload = await restrictedCall.json() as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    expect(restrictedPayload.result?.isError).toBe(true);
    expect(restrictedPayload.result?.content?.[0]?.text ?? "").toContain("restricted");
  } finally {
    await page.request.patch(`/api/hosts/${LOCAL_HOST_ID}`, { data: { name: original.name } }).catch(() => null);
    for (const id of [keyId, restrictedKeyId]) {
      if (!id) continue;
      await page.request.delete(`/api/keys/${id}`).catch(() => null);
      await page.request.delete(`/api/keys/${id}/permanent`).catch(() => null);
    }
    if (groupId) await deleteGroupById(page.request, groupId);
    if (restrictedGroupId) await deleteGroupById(page.request, restrictedGroupId);
    await deleteGroupsByName(page.request, [groupName, `E2E Rename Restricted ${stamp}`]);
    await page.request.patch(`/api/hosts/${LOCAL_HOST_ID}`, { data: { groupId: original.groupId } }).catch(() => null);
    await cleanupE2EGroups(page.request);
  }
});
