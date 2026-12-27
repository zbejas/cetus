import { useEffect, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ChevronRight, Container, Cpu, FolderKanban, HardDrive, Images, Layers, Pencil, Plus, RefreshCw, Server } from "lucide-react";
import type { HostGroupSummary, HostSummary } from "@shared/types";
import { ApiError, can, scopeReason } from "../lib/api";
import {
  useAssignHostGroup,
  useHostGroups,
  useHosts,
  useMe,
  useUiPreferences,
  useUpdateAllWorkers,
  useUpdateUiPreferences,
  useUpdateWorker,
} from "../lib/queries";
import { Badge, Button, Dialog, EmptyState, PageHeader, Skeleton } from "../components/ui";
import { StatusDot } from "../components/Status";
import { useToast } from "../components/Toast";
import { GroupColorDot, GroupSectionHeader, groupInfo, type GroupHeaderInfo } from "../components/HostGroups";
import { HostGroupsDialog } from "../components/HostGroupsDialog";
import { RenameHostDialog } from "../components/RenameHostDialog";
import { formatBytes, relativeTime } from "../lib/format";

export function HostsPage() {
  const hosts = useHosts();
  const hostGroups = useHostGroups();
  const me = useMe();
  const updateWorker = useUpdateWorker();
  const updateAllWorkers = useUpdateAllWorkers();
  const assignHostGroup = useAssignHostGroup();
  const uiPrefs = useUiPreferences();
  const updateUiPrefs = useUpdateUiPreferences();
  const toast = useToast();
  const list = useMemo(() => hosts.data ?? [], [hosts.data]);
  const online = list.filter((host) => host.status === "online").length;
  const canUpdate = can(me.data?.actor.scopes, "updates:apply");
  const canAssign = can(me.data?.actor.scopes, "hosts:write");
  const canRename = can(me.data?.actor.scopes, "hosts:write");
  const [updateTarget, setUpdateTarget] = useState<HostSummary | null>(null);
  const [updateAllOpen, setUpdateAllOpen] = useState(false);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<HostSummary | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>(uiPrefs.collapsedHostGroups);

  useEffect(() => {
    if (!updateUiPrefs.isPending) setCollapsedGroups(uiPrefs.collapsedHostGroups);
  }, [uiPrefs.collapsedHostGroups, updateUiPrefs.isPending]);

  const namedGroups = useMemo(
    () => [...(hostGroups.data ?? [])].sort((a, b) => a.position - b.position || a.name.localeCompare(b.name)),
    [hostGroups.data],
  );

  const sections = useMemo(() => {
    if (namedGroups.length === 0) return [] as Array<{ group: GroupHeaderInfo; hosts: HostSummary[] }>;
    const known = new Set(namedGroups.map((group) => group.id));
    const result = namedGroups
      .map((group) => ({
        group: groupInfo(group.id, group.name, group.color),
        hosts: list.filter((host) => host.groupId === group.id),
      }))
      .filter((section) => section.hosts.length > 0);
    const ungroupedHosts = list.filter((host) => !host.groupId || !known.has(host.groupId));
    if (ungroupedHosts.length > 0) {
      result.push({ group: groupInfo(null, null, null), hosts: ungroupedHosts });
    }
    return result;
  }, [namedGroups, list]);

  const updateableWorkers = list.filter((host) =>
    host.kind === "worker"
    && host.workerUpdateAvailable
    && host.workerUpdateSupported
    && host.status === "online"
  );
  const blockedWorkers = list.filter((host) =>
    host.kind === "worker"
    && (host.workerUpdateAvailable || !host.cetusVersion)
    && !(host.workerUpdateAvailable && host.workerUpdateSupported && host.status === "online")
  );
  const managerVersion = list.find((host) => host.kind === "local")?.cetusVersion ?? null;

  async function confirmWorkerUpdate() {
    if (!updateTarget) return;
    try {
      await updateWorker.mutateAsync(updateTarget.id);
      toast.success("Worker update started", `${updateTarget.name} will reconnect when the new container is healthy.`);
      setUpdateTarget(null);
    } catch (error) {
      toast.error("Worker update failed", errorMessage(error, "The worker update could not be started."));
    }
  }

  async function confirmWorkerUpdates() {
    try {
      const result = await updateAllWorkers.mutateAsync();
      setUpdateAllOpen(false);
      if (result.started.length > 0) {
        toast.success(
          result.started.length === 1 ? "Worker update started" : `${result.started.length} worker updates started`,
          result.skipped.length > 0
            ? `${result.skipped.length} skipped. ${result.skipped[0]?.reason ?? ""}`
            : "Each worker reconnects when its new container is healthy.",
        );
      } else {
        toast.push({
          title: "No worker updates started",
          description: result.skipped[0]?.reason ?? "No online worker was eligible.",
          tone: "info",
        });
      }
    } catch (error) {
      toast.error("Worker updates failed", errorMessage(error, "The worker updates could not be started."));
    }
  }

  function toggleGroupCollapse(groupId: string) {
    const current = collapsedGroups;
    const next = current.includes(groupId)
      ? current.filter((id) => id !== groupId)
      : [...current, groupId];
    setCollapsedGroups(next);
    updateUiPrefs.mutate(
      { collapsedHostGroups: next },
      {
        onError: (error) => {
          setCollapsedGroups(current);
          toast.error("Could not save group view", errorMessage(error, "The collapse state was not saved."));
        },
      },
    );
  }

  async function assignHostToGroup(host: HostSummary, groupId: string) {
    try {
      await assignHostGroup.mutateAsync({ hostId: host.id, groupId: groupId || null });
      const groupName = groupId
        ? namedGroups.find((group) => group.id === groupId)?.name ?? "selected group"
        : "Ungrouped";
      toast.success("Host group updated", `${host.name} moved to ${groupName}.`);
    } catch (error) {
      toast.error("Host group change failed", errorMessage(error, "The host group could not be changed."));
    }
  }

  function renderHostCard(host: HostSummary) {
    return (
      <HostCard
        key={host.id}
        host={host}
        groups={namedGroups}
        canUpdate={canUpdate}
        canAssign={canAssign}
        canRename={canRename}
        updating={updateWorker.isPending && updateWorker.variables === host.id}
        updateBusy={updateWorker.isPending}
        assignPending={assignHostGroup.isPending && assignHostGroup.variables?.hostId === host.id}
        onUpdate={setUpdateTarget}
        onAssignGroup={(target, groupId) => void assignHostToGroup(target, groupId)}
        onRename={setRenameTarget}
      />
    );
  }

  return (
    <div>
      <PageHeader
        title="Hosts"
        description={list.length ? `${list.length} hosts · ${online} online` : "Docker engines managed by this Cetus instance."}
        actions={
          <>
            {canAssign ? (
              <Button onClick={() => setGroupsOpen(true)}>
                <FolderKanban size={14} /> Manage groups
              </Button>
            ) : null}
            <Button
              variant="primary"
              onClick={() => setUpdateAllOpen(true)}
              disabled={!canUpdate || updateableWorkers.length === 0 || updateAllWorkers.isPending}
              title={
                !canUpdate
                  ? scopeReason("updates:apply")
                  : updateableWorkers.length === 0
                    ? "No online worker can update from the panel."
                    : `Update ${updateableWorkers.length} worker${updateableWorkers.length === 1 ? "" : "s"}`
              }
            >
              <RefreshCw size={14} /> Update all
            </Button>
            <Link to="/hosts/enroll" className="btn">
              <Plus size={14} /> Add worker
            </Link>
          </>
        }
      />

      {hosts.isLoading ? (
        <div className="hosts-grid" aria-busy="true">
          {[0, 1, 2].map((index) => (
            <div key={index} className="panel" style={{ padding: 18, display: "grid", gap: 12 }}>
              <Skeleton className="h-5 w-40" />
              <Skeleton className="h-3 w-56" />
              <Skeleton className="h-16 w-full" />
            </div>
          ))}
        </div>
      ) : hosts.isError ? (
        <div className="panel">
          <EmptyState
            icon={<Server size={20} />}
            title="Hosts unavailable"
            description="Cetus could not load the host list."
            action={<Button onClick={() => void hosts.refetch()}>Retry</Button>}
          />
        </div>
      ) : list.length === 0 ? (
        <div className="panel">
          <EmptyState
            icon={<Server size={20} />}
            title="No hosts yet"
            description="Enroll a worker or start the local manager with the Docker socket mounted."
            action={<Link to="/hosts/enroll" className="btn btn-primary">Add a worker</Link>}
          />
        </div>
      ) : namedGroups.length === 0 ? (
        <div className="hosts-grid">
          {list.map((host) => renderHostCard(host))}
        </div>
      ) : (
        <div>
          {sections.map((section) => {
            const collapsed = collapsedGroups.includes(section.group.id);
            const onlineCount = section.hosts.filter((host) => host.status === "online").length;
            const stackCount = section.hosts.reduce((sum, host) => sum + host.stackCount, 0);
            return (
              <section key={section.group.id} className="group-section" aria-label={`${section.group.name} hosts`}>
                <GroupSectionHeader
                  group={section.group}
                  summary={`${onlineCount}/${section.hosts.length} online`}
                  collapsed={collapsed}
                  onToggleCollapse={() => toggleGroupCollapse(section.group.id)}
                  showActions
                  hostCount={section.hosts.length}
                  stackCount={stackCount}
                />
                {collapsed ? null : (
                  <div className="hosts-grid">
                    {section.hosts.map((host) => renderHostCard(host))}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      <HostGroupsDialog open={groupsOpen} onClose={() => setGroupsOpen(false)} />
      <RenameHostDialog host={renameTarget} onClose={() => setRenameTarget(null)} />

      <Dialog
        open={updateTarget !== null}
        onClose={() => {
          if (!updateWorker.isPending) setUpdateTarget(null);
        }}
        title={updateTarget ? `Update ${updateTarget.name}` : "Update worker"}
        footer={
          <>
            <Button variant="ghost" onClick={() => setUpdateTarget(null)} disabled={updateWorker.isPending}>Cancel</Button>
            <Button variant="primary" onClick={() => void confirmWorkerUpdate()} loading={updateWorker.isPending}>
              Update worker
            </Button>
          </>
        }
      >
        <p style={{ marginTop: 0, color: "var(--text-soft)" }}>
          This pulls the current Cetus image and recreates the worker container. The worker is briefly offline while the
          new container starts and passes its health check.
        </p>
        <div className="surface-soft" style={{ display: "grid", gap: 4, padding: "10px 12px", fontSize: 12 }}>
          <span>Worker version: <span className="mono">{updateTarget?.cetusVersion ?? "not reported"}</span></span>
          <span className="muted">The manager and worker images should match after the update.</span>
        </div>
      </Dialog>

      <Dialog
        open={updateAllOpen}
        onClose={() => {
          if (!updateAllWorkers.isPending) setUpdateAllOpen(false);
        }}
        title={updateableWorkers.length === 1 ? "Update 1 worker" : `Update ${updateableWorkers.length} workers`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setUpdateAllOpen(false)} disabled={updateAllWorkers.isPending}>Cancel</Button>
            <Button variant="primary" onClick={() => void confirmWorkerUpdates()} loading={updateAllWorkers.isPending}>
              <RefreshCw size={14} /> Update all
            </Button>
          </>
        }
      >
        <p style={{ marginTop: 0, color: "var(--text-soft)" }}>
          This pulls the current Cetus image on each worker and recreates its container. Every worker reconnects when its
          new container is healthy.
        </p>
        <div className="surface-soft" style={{ display: "grid", gap: 6, padding: "10px 12px", fontSize: 12, maxHeight: 240, overflowY: "auto" }}>
          {updateableWorkers.map((worker) => (
            <div key={worker.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <span>{worker.name}</span>
              <span className="mono muted" style={{ fontSize: 11 }}>
                {worker.cetusVersion ?? "unknown"} → {managerVersion ?? "manager"}
              </span>
            </div>
          ))}
        </div>
        {blockedWorkers.length > 0 ? (
          <p className="help" style={{ marginTop: 10 }}>
            {blockedWorkers.length} worker{blockedWorkers.length === 1 ? "" : "s"} need a manual update or are offline
            and will be skipped.
          </p>
        ) : null}
      </Dialog>
    </div>
  );
}

function HostCard({
  host,
  groups,
  canUpdate,
  canAssign,
  canRename,
  updating,
  updateBusy,
  assignPending,
  onUpdate,
  onAssignGroup,
  onRename,
}: {
  host: HostSummary;
  groups: HostGroupSummary[];
  canUpdate: boolean;
  canAssign: boolean;
  canRename: boolean;
  updating: boolean;
  updateBusy: boolean;
  assignPending: boolean;
  onUpdate: (host: HostSummary) => void;
  onAssignGroup: (host: HostSummary, groupId: string) => void;
  onRename: (host: HostSummary) => void;
}) {
  const memoryPercent = host.memory && host.memoryUsed !== null
    ? Math.min(100, (host.memoryUsed / host.memory) * 100)
    : null;
  const diskPercent = host.diskTotal && host.diskUsed !== null
    ? Math.min(100, (host.diskUsed / host.diskTotal) * 100)
    : null;
  const updateReason = !host.workerUpdateSupported
    ? "Update this worker manually once to enable panel updates."
    : host.status !== "online"
      ? "This worker is offline. Start it before updating."
      : !canUpdate
        ? scopeReason("updates:apply")
        : undefined;
  const missingGroupOption = host.groupId && !groups.some((group) => group.id === host.groupId)
    ? { id: host.groupId, name: host.groupName ?? "Current group" }
    : null;

  return (
    <div className="panel host-card">
      <Link
        to="/hosts/$hostId"
        params={{ hostId: host.id }}
        className="host-card-overlay"
        aria-label={`Open ${host.name}`}
      />
      <div className="host-card-head">
        <div style={{ display: "flex", alignItems: "center", gap: 9, minWidth: 0 }}>
          <span className="host-icon"><Server size={16} /></span>
          <div style={{ minWidth: 0 }}>
            <div className="host-card-name">{host.name}</div>
            <div className="host-card-meta" style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <span className="chip" style={{ height: 20, padding: "0 6px", fontSize: 10 }} title={`Group: ${host.groupName ?? "Ungrouped"}`}>
                <GroupColorDot color={host.groupColor} size={7} />
                {host.groupName ?? "Ungrouped"}
              </span>
              <span>
                {host.kind === "local" ? "Local manager" : "Worker host"} · {host.dockerVersion ?? "Docker not reported"} · Cetus {host.cetusVersion ?? "version not reported"}
              </span>
            </div>
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
          {host.kind === "worker" && !host.cetusVersion ? <Badge tone="warn">Manual update</Badge> : null}
          {host.workerUpdateAvailable ? <Badge tone="warn">Update available</Badge> : null}
          <Badge tone={host.status === "online" ? "success" : "danger"}>
            <StatusDot status={host.status} /> {host.status}
          </Badge>
        </div>
      </div>

      <div className="host-card-os">{host.os ?? "Operating system not reported"} / {host.arch ?? "arch n/a"} · {host.cpus ?? "n/a"} CPUs</div>

      <div className="host-card-stats">
        <span><Layers size={12} /> <strong>{host.stackCount}</strong> {host.stackCount === 1 ? "stack" : "stacks"}</span>
        <span><Container size={12} /> <strong>{host.containerCount}</strong> {host.containerCount === 1 ? "container" : "containers"}</span>
        <span><Images size={12} /> <strong>{host.imageCount}</strong> {host.imageCount === 1 ? "image" : "images"}</span>
      </div>

      <div className="host-card-meters">
        <div>
          <span><Cpu size={11} /> CPU <em>{host.cpuUsage === null ? "n/a" : `${Math.round(host.cpuUsage)}%`}</em></span>
          <div className="progress" data-tone={host.cpuUsage && host.cpuUsage > 80 ? "danger" : "success"}>
            <span style={{ width: `${Math.min(100, host.cpuUsage ?? 0)}%` }} />
          </div>
        </div>
        <div>
          <span><HardDrive size={11} /> Disk <em>{diskPercent === null ? "n/a" : `${Math.round(diskPercent)}%`}</em></span>
          <div className="progress" data-tone={diskPercent && diskPercent > 85 ? "danger" : "success"}>
            <span style={{ width: `${diskPercent ?? 0}%` }} />
          </div>
        </div>
      </div>

      <div className="host-card-foot">
        <span className="muted">{host.memory && host.memoryUsed !== null ? `${formatBytes(host.memoryUsed)} of ${formatBytes(host.memory)} memory` : "Memory not reported"}</span>
        <span className="muted">seen {relativeTime(host.lastSeenAt)}</span>
        {canAssign ? (
          <span
            className="host-card-action"
            onClick={(event) => event.stopPropagation()}
            style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 6 }}
          >
            <select
              className="select"
              aria-label={`Group for ${host.name}`}
              value={host.groupId ?? ""}
              onChange={(event) => onAssignGroup(host, event.target.value)}
              disabled={assignPending}
              style={{ width: "auto", minHeight: 28, height: 28, padding: "2px 8px", fontSize: 11, maxWidth: 170 }}
            >
              <option value="">Ungrouped</option>
              {groups.map((group) => (
                <option key={group.id} value={group.id}>{group.name}</option>
              ))}
              {missingGroupOption ? (
                <option value={missingGroupOption.id}>{missingGroupOption.name}</option>
              ) : null}
            </select>
          </span>
        ) : null}
        {canRename ? (
          <span
            className="host-card-action"
            onClick={(event) => event.stopPropagation()}
            style={{ display: "inline-flex", alignItems: "center" }}
          >
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onRename(host)}
              aria-label={`Rename ${host.name}`}
              title={`Rename ${host.name}`}
            >
              <Pencil size={12} /> Rename
            </Button>
          </span>
        ) : null}
        {host.workerUpdateAvailable ? (
          <span className="host-card-action" style={canAssign ? undefined : { marginLeft: "auto" }}>
            <Button
              size="sm"
              variant="primary"
              onClick={() => onUpdate(host)}
              loading={updating}
              disabled={!host.workerUpdateSupported || host.status !== "online" || !canUpdate || updateBusy}
              title={updateReason}
            >
              Update worker
            </Button>
          </span>
        ) : (
          <ChevronRight size={14} style={canAssign ? undefined : { marginLeft: "auto" }} />
        )}
      </div>
    </div>
  );
}

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof ApiError) return error.message;
  return error instanceof Error ? error.message : fallback;
}
