import { useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import { ArrowDown, ArrowUp, Trash2 } from "lucide-react";
import { DEFAULT_GROUP_COLOR, GROUP_COLORS, type GroupColor } from "@shared/hostGroups";
import type { HostGroupSummary } from "@shared/types";
import { ApiError } from "../lib/api";
import {
  useCreateHostGroup,
  useDeleteHostGroup,
  useHostGroupImpact,
  useHostGroups,
  useReorderHostGroups,
  useUiPreferences,
  useUpdateHostGroup,
  useUpdateUiPreferences,
} from "../lib/queries";
import { useToast } from "./Toast";
import { Button, Dialog, IconButton, Input, Skeleton } from "./ui";
import { GROUP_COLOR_HEX, GroupColorDot } from "./HostGroups";

export function HostGroupsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const groupsQuery = useHostGroups();
  const createGroup = useCreateHostGroup();
  const reorderGroups = useReorderHostGroups();
  const uiPrefs = useUiPreferences();
  const updateUiPrefs = useUpdateUiPreferences();
  const toast = useToast();

  const groups = useMemo(
    () => [...(groupsQuery.data ?? [])].sort((a, b) => a.position - b.position || a.name.localeCompare(b.name)),
    [groupsQuery.data],
  );

  const [newName, setNewName] = useState("");
  const [newColor, setNewColor] = useState<GroupColor>(DEFAULT_GROUP_COLOR);
  const [createError, setCreateError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<HostGroupSummary | null>(null);

  useEffect(() => {
    if (open) return;
    setNewName("");
    setNewColor(DEFAULT_GROUP_COLOR);
    setCreateError(null);
    setDeleteTarget(null);
  }, [open]);

  async function submitCreate(event: FormEvent) {
    event.preventDefault();
    const name = newName.trim();
    if (!name) {
      setCreateError("Group name is required.");
      return;
    }
    setCreateError(null);
    try {
      const created = await createGroup.mutateAsync({ name, color: newColor });
      toast.success("Host group created", `${created.name} is ready.`);
      setNewName("");
      setNewColor(DEFAULT_GROUP_COLOR);
    } catch (error) {
      const message = errorMessage(error, "The host group could not be created.");
      setCreateError(message);
      toast.error("Could not create group", message);
    }
  }

  async function moveGroup(index: number, delta: number) {
    const target = index + delta;
    if (target < 0 || target >= groups.length || reorderGroups.isPending) return;
    const next = [...groups];
    [next[index], next[target]] = [next[target], next[index]];
    try {
      await reorderGroups.mutateAsync(next.map((group) => group.id));
    } catch (error) {
      toast.error("Could not reorder groups", errorMessage(error, "The group order could not be saved."));
    }
  }

  function handleDeleted(groupId: string) {
    setDeleteTarget((current) => (current?.id === groupId ? null : current));
    if (uiPrefs.collapsedHostGroups.includes(groupId)) {
      updateUiPrefs.mutate({
        collapsedHostGroups: uiPrefs.collapsedHostGroups.filter((id) => id !== groupId),
      });
    }
  }

  return (
    <>
      <Dialog
        open={open}
        onClose={onClose}
        title="Manage host groups"
        wide
        footer={
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
        }
      >
        <form
          onSubmit={(event) => void submitCreate(event)}
          style={{ display: "grid", gap: 8, paddingBottom: 16, borderBottom: "1px solid var(--border)" }}
        >
          <div>
            <label className="label" htmlFor="new-host-group-name">Group name</label>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <Input
                id="new-host-group-name"
                value={newName}
                onChange={(event) => {
                  setNewName(event.target.value);
                  if (createError) setCreateError(null);
                }}
                placeholder="Homelab VMs"
                maxLength={80}
                disabled={createGroup.isPending}
                aria-invalid={createError ? true : undefined}
                style={{ flex: "1 1 180px", width: "auto" }}
              />
              <GroupColorPicker
                label="New group color"
                value={newColor}
                onChange={setNewColor}
                disabled={createGroup.isPending}
              />
              <Button type="submit" variant="primary" loading={createGroup.isPending} disabled={createGroup.isPending}>
                Add group
              </Button>
            </div>
            <div className="help">Pick a name and color. Groups order the host list and power shared stack actions.</div>
            {createError ? (
              <div
                role="alert"
                style={{
                  marginTop: 8,
                  padding: "8px 10px",
                  borderRadius: 8,
                  background: "var(--danger-soft)",
                  border: "1px solid color-mix(in oklab, var(--danger) 35%, transparent)",
                  color: "var(--danger)",
                  fontSize: 12,
                }}
              >
                {createError}
              </div>
            ) : null}
          </div>
        </form>

        <div style={{ marginTop: 16 }}>
          {groupsQuery.isLoading ? (
            <div style={{ display: "grid", gap: 10 }}>
              {[0, 1, 2].map((index) => (
                <Skeleton key={index} className="h-10 w-full" />
              ))}
            </div>
          ) : groupsQuery.isError ? (
            <div
              role="alert"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                flexWrap: "wrap",
                padding: "10px 12px",
                borderRadius: 9,
                background: "var(--danger-soft)",
                border: "1px solid color-mix(in oklab, var(--danger) 35%, transparent)",
                color: "var(--danger)",
                fontSize: 12,
              }}
            >
              <span>{errorMessage(groupsQuery.error, "Host groups could not be loaded.")}</span>
              <Button size="sm" variant="ghost" onClick={() => void groupsQuery.refetch()}>
                Retry
              </Button>
            </div>
          ) : groups.length === 0 ? (
            <div className="surface-soft" style={{ padding: 18, textAlign: "center" }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>No host groups yet</div>
              <div className="muted" style={{ marginTop: 4, fontSize: 12 }}>
                Create groups such as Homelab VMs or Servers outside home.
              </div>
            </div>
          ) : (
            <div>
              {groups.map((group, index) => (
                <GroupManageRow
                  key={group.id}
                  group={group}
                  index={index}
                  total={groups.length}
                  reorderPending={reorderGroups.isPending}
                  onMove={(delta) => void moveGroup(index, delta)}
                  onDelete={() => setDeleteTarget(group)}
                />
              ))}
            </div>
          )}
        </div>
      </Dialog>

      {deleteTarget ? (
        <DeleteGroupDialog
          group={deleteTarget}
          onClose={() => setDeleteTarget(null)}
          onDeleted={handleDeleted}
        />
      ) : null}
    </>
  );
}

function GroupManageRow({
  group,
  index,
  total,
  reorderPending,
  onMove,
  onDelete,
}: {
  group: HostGroupSummary;
  index: number;
  total: number;
  reorderPending: boolean;
  onMove: (delta: number) => void;
  onDelete: () => void;
}) {
  const updateGroup = useUpdateHostGroup();
  const toast = useToast();
  const [name, setName] = useState(group.name);
  const [color, setColor] = useState<GroupColor>(group.color);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setName(group.name);
    setColor(group.color);
  }, [group.name, group.color]);

  const dirty = name !== group.name || color !== group.color;
  const pending = updateGroup.isPending;

  async function save() {
    if (pending || !dirty) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Group name is required.");
      return;
    }
    setError(null);
    try {
      const updated = await updateGroup.mutateAsync({
        id: group.id,
        body: { name: trimmed, color },
      });
      setName(updated.name);
      setColor(updated.color);
      toast.success("Host group updated", `${updated.name} was saved.`);
    } catch (caught) {
      const message = errorMessage(caught, "The host group could not be saved.");
      setError(message);
      toast.error("Could not update group", message);
    }
  }

  function reset() {
    setName(group.name);
    setColor(group.color);
    setError(null);
  }

  return (
    <div style={{ padding: "10px 0", borderBottom: "1px solid var(--border)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
          <IconButton
            label={`Move ${group.name} up`}
            disabled={index === 0 || reorderPending}
            onClick={() => onMove(-1)}
          >
            <ArrowUp size={14} />
          </IconButton>
          <IconButton
            label={`Move ${group.name} down`}
            disabled={index === total - 1 || reorderPending}
            onClick={() => onMove(1)}
          >
            <ArrowDown size={14} />
          </IconButton>
        </div>
        <GroupColorDot color={color} />
        <Input
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            if (error) setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void save();
            }
          }}
          aria-label={`Name for ${group.name}`}
          maxLength={80}
          disabled={pending}
          aria-invalid={error ? true : undefined}
          style={{ flex: "1 1 180px", width: "auto", minWidth: 130 }}
        />
        <GroupColorPicker
          label={`Color for ${group.name}`}
          value={color}
          onChange={(next) => {
            setColor(next);
            if (error) setError(null);
          }}
          disabled={pending}
          size={22}
        />
        <span className="muted" style={{ fontSize: 11, whiteSpace: "nowrap" }}>
          {group.hostCount} {group.hostCount === 1 ? "host" : "hosts"}
        </span>
        {dirty ? (
          <>
            <Button size="sm" variant="primary" onClick={() => void save()} loading={pending} disabled={pending}>
              Save
            </Button>
            <Button size="sm" variant="ghost" onClick={reset} disabled={pending}>
              Cancel
            </Button>
          </>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          onClick={onDelete}
          disabled={pending || reorderPending}
          aria-label={`Delete ${group.name}`}
          title={`Delete ${group.name}`}
          style={{ color: "var(--danger)" }}
        >
          <Trash2 size={13} /> Delete
        </Button>
      </div>
      {error ? (
        <div
          role="alert"
          style={{
            marginTop: 8,
            padding: "8px 10px",
            borderRadius: 8,
            background: "var(--danger-soft)",
            border: "1px solid color-mix(in oklab, var(--danger) 35%, transparent)",
            color: "var(--danger)",
            fontSize: 12,
          }}
        >
          {error}
        </div>
      ) : null}
    </div>
  );
}

function GroupColorPicker({
  label,
  value,
  onChange,
  disabled = false,
  size = 24,
}: {
  label: string;
  value: GroupColor;
  onChange: (color: GroupColor) => void;
  disabled?: boolean;
  size?: number;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      style={{ display: "inline-flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}
    >
      {GROUP_COLORS.map((color) => {
        const selected = value === color;
        const hex = GROUP_COLOR_HEX[color] ?? "var(--muted)";
        return (
          <button
            key={color}
            type="button"
            aria-label={`${label}: ${color}`}
            aria-pressed={selected}
            title={color}
            disabled={disabled}
            onClick={() => onChange(color)}
            style={{
              display: "inline-grid",
              placeItems: "center",
              width: size,
              height: size,
              padding: 0,
              border: selected ? "2px solid var(--text)" : "1px solid var(--border)",
              borderRadius: 999,
              background: "transparent",
              cursor: disabled ? "not-allowed" : "pointer",
              opacity: disabled ? 0.55 : 1,
            }}
          >
            <span
              aria-hidden="true"
              style={{
                width: Math.max(8, size - 12),
                height: Math.max(8, size - 12),
                borderRadius: 999,
                background: hex,
                boxShadow: `0 0 0 2px color-mix(in oklab, ${hex} 18%, transparent)`,
              }}
            />
          </button>
        );
      })}
    </div>
  );
}

function DeleteGroupDialog({
  group,
  onClose,
  onDeleted,
}: {
  group: HostGroupSummary;
  onClose: () => void;
  onDeleted: (groupId: string) => void;
}) {
  const impact = useHostGroupImpact(group.id);
  const deleteGroup = useDeleteHostGroup();
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    if (deleteGroup.isPending) return;
    setError(null);
    try {
      await deleteGroup.mutateAsync(group.id);
      toast.success("Host group deleted", `${group.name} was removed. Its hosts and stacks are now Ungrouped.`);
      onDeleted(group.id);
      onClose();
    } catch (caught) {
      const message = errorMessage(caught, "The host group could not be deleted.");
      setError(message);
      toast.error("Could not delete group", message);
    }
  }

  const data = impact.data;

  return (
    <Dialog
      open
      onClose={() => {
        if (!deleteGroup.isPending) onClose();
      }}
      title={`Delete ${group.name}`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={deleteGroup.isPending}>
            Cancel
          </Button>
          <Button
            variant="danger"
            onClick={() => void confirm()}
            loading={deleteGroup.isPending}
            disabled={deleteGroup.isPending || impact.isLoading || impact.isError}
          >
            <Trash2 size={14} /> Delete group
          </Button>
        </>
      }
    >
      <p style={{ marginTop: 0, color: "var(--text-soft)", fontSize: 13, lineHeight: 1.55 }}>
        Deleting <strong>{group.name}</strong> only removes the group. Hosts and stacks in it are kept and move to
        Ungrouped.
      </p>
      {impact.isLoading ? (
        <div className="surface-soft" style={{ display: "grid", gap: 8, padding: 14 }}>
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-4 w-56" />
          <Skeleton className="h-4 w-40" />
        </div>
      ) : impact.isError ? (
        <div
          role="alert"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            flexWrap: "wrap",
            padding: "10px 12px",
            borderRadius: 9,
            background: "var(--danger-soft)",
            border: "1px solid color-mix(in oklab, var(--danger) 35%, transparent)",
            color: "var(--danger)",
            fontSize: 12,
          }}
        >
          <span>{errorMessage(impact.error, "Could not check what this group affects.")}</span>
          <Button size="sm" variant="ghost" onClick={() => void impact.refetch()}>
            Retry
          </Button>
        </div>
      ) : data ? (
        <>
          <div className="surface-soft" style={{ marginTop: 12, padding: "12px 14px" }}>
            <dl className="kv">
              <dt>Hosts</dt>
              <dd>{countLabel(data.hosts, "host")} move to Ungrouped</dd>
              <dt>Stacks</dt>
              <dd>{countLabel(data.stacks, "stack")} stay in place and become Ungrouped</dd>
              <dt>Tasks</dt>
              <dd>{countLabel(data.tasks, "task")} lose this group as a target</dd>
              <dt>API keys</dt>
              <dd>{countLabel(data.keys, "API key")} lose this group scope</dd>
              <dt>Registry credentials</dt>
              <dd>{countLabel(data.registryCredentials, "registry credential")} lose this group scope</dd>
              <dt>User grants</dt>
              <dd>{countLabel(data.users, "user grant")} lose this group scope</dd>
            </dl>
          </div>
          <p className="help" style={{ marginTop: 10 }}>
            You can create a group with the same name again at any time.
          </p>
        </>
      ) : null}
      {error ? (
        <div
          role="alert"
          style={{
            marginTop: 10,
            padding: "8px 10px",
            borderRadius: 8,
            background: "var(--danger-soft)",
            border: "1px solid color-mix(in oklab, var(--danger) 35%, transparent)",
            color: "var(--danger)",
            fontSize: 12,
          }}
        >
          {error}
        </div>
      ) : null}
    </Dialog>
  );
}

function countLabel(count: number, singular: string) {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof ApiError) return error.message;
  return error instanceof Error ? error.message : fallback;
}
