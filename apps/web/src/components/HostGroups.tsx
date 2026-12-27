import { useState } from "react";
import type { ReactNode } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  MoreHorizontal,
  Play,
  RefreshCw,
  RotateCw,
  Square,
} from "lucide-react";
import { can, scopeReason } from "../lib/api";
import { useActionHostGroup, useMe } from "../lib/queries";
import { cn } from "../lib/format";
import { useToast } from "./Toast";
import { Button, Dialog } from "./ui";

export const UNGROUPED_GROUP_ID = "ungrouped";

export interface GroupHeaderInfo {
  id: string;
  name: string;
  color: string | null;
}

export const GROUP_COLOR_HEX: Record<string, string> = {
  abyss: "#2dd4bf",
  iris: "#a78bfa",
  kelp: "#4ade80",
  glacier: "#38bdf8",
  bloom: "#f472b6",
  ember: "#fb923c",
};

export function groupInfo(
  groupId: string | null | undefined,
  groupName: string | null | undefined,
  groupColor: string | null | undefined,
): GroupHeaderInfo {
  if (!groupId && !groupName) {
    return { id: UNGROUPED_GROUP_ID, name: "Ungrouped", color: null };
  }
  return {
    id: groupId ?? UNGROUPED_GROUP_ID,
    name: groupName ?? groupId ?? "Ungrouped",
    color: groupColor ?? null,
  };
}

export function GroupColorDot({ color, size = 10 }: { color: string | null; size?: number }) {
  const hex = color ? GROUP_COLOR_HEX[color] ?? "var(--muted)" : "var(--muted)";
  return (
    <span
      className="group-color-dot"
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        background: hex,
        boxShadow: `0 0 0 3px color-mix(in oklab, ${hex} 18%, transparent)`,
      }}
    />
  );
}

type GroupActionName = "start" | "stop" | "restart" | "update";

const GROUP_ACTION_LABELS: Record<GroupActionName, string> = {
  start: "Start",
  stop: "Stop",
  restart: "Restart",
  update: "Update",
};

const GROUP_ACTIONS: {
  action: GroupActionName;
  icon: typeof Play;
  hint: string;
  scope: "stacks:deploy" | "updates:apply";
}[] = [
  { action: "start", icon: Play, hint: "Start every stack in this group.", scope: "stacks:deploy" },
  { action: "restart", icon: RotateCw, hint: "Restart stacks in place.", scope: "stacks:deploy" },
  { action: "stop", icon: Square, hint: "Stop every stack in this group.", scope: "stacks:deploy" },
  { action: "update", icon: RefreshCw, hint: "Pull newer images and recreate services.", scope: "updates:apply" },
];

export function GroupSectionHeader({
  group,
  summary,
  collapsed = false,
  onToggleCollapse,
  showActions = true,
  hostCount = 0,
  stackCount = 0,
  className,
}: {
  group: GroupHeaderInfo;
  summary?: ReactNode;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  showActions?: boolean;
  hostCount?: number;
  stackCount?: number;
  className?: string;
}) {
  const [actionsOpen, setActionsOpen] = useState(false);
  const [stopConfirm, setStopConfirm] = useState(false);
  const [pendingAction, setPendingAction] = useState<GroupActionName | null>(null);
  const me = useMe();
  const toast = useToast();
  const groupAction = useActionHostGroup();
  const canDeploy = can(me.data?.actor.scopes, "stacks:deploy");
  const canApply = can(me.data?.actor.scopes, "updates:apply");
  const canAnyAction = canDeploy || canApply;

  function closeActions() {
    if (pendingAction) return;
    setActionsOpen(false);
    setStopConfirm(false);
  }

  async function runAction(action: GroupActionName) {
    if (action === "stop" && !stopConfirm) {
      setStopConfirm(true);
      return;
    }
    const allowed = action === "update" ? canApply : canDeploy;
    if (!allowed || pendingAction) return;
    setPendingAction(action);
    try {
      const result = await groupAction.mutateAsync({ groupId: group.id, action });
      const label = GROUP_ACTION_LABELS[action];
      const parts: string[] = [];
      if (result.started.length > 0) parts.push(`${result.started.length} started`);
      if (result.queued.length > 0) parts.push(`${result.queued.length} queued`);
      if (result.skipped.length > 0) parts.push(`${result.skipped.length} skipped`);
      let description = parts.length > 0 ? parts.join(", ") : "No stacks were affected.";
      const firstReason = result.skipped.find((item) => item.reason)?.reason;
      if (
        firstReason
        && (result.skipped.length > 0 || (result.started.length === 0 && result.queued.length === 0))
      ) {
        description = `${description}. ${firstReason}`;
      }
      const title = `${label} stacks`;
      if (result.started.length + result.queued.length > 0 && result.skipped.length === 0) {
        toast.success(title, description);
      } else {
        toast.push({ title, description, tone: "info" });
      }
      setActionsOpen(false);
      setStopConfirm(false);
    } catch (error) {
      toast.error(
        `${GROUP_ACTION_LABELS[action]} failed`,
        error instanceof Error ? error.message : "Unknown error",
      );
    } finally {
      setPendingAction(null);
    }
  }

  return (
    <div className={cn("group-section-header", className)}>
      <div className="group-section-title">
        <GroupColorDot color={group.color} />
        <span className="group-section-name">{group.name}</span>
      </div>
      {summary !== undefined && summary !== null ? (
        <span className="group-section-summary">{summary}</span>
      ) : null}
      {hostCount > 0 || stackCount > 0 ? (
        <span className="group-section-counts">
          {hostCount > 0 ? (
            <span>{hostCount} {hostCount === 1 ? "host" : "hosts"}</span>
          ) : null}
          {stackCount > 0 ? (
            <span>{stackCount} {stackCount === 1 ? "stack" : "stacks"}</span>
          ) : null}
        </span>
      ) : null}
      {onToggleCollapse || showActions ? (
        <div className="group-section-actions">
          {onToggleCollapse ? (
            <button
              type="button"
              className="group-header-button"
              aria-expanded={!collapsed}
              aria-label={collapsed ? `Expand ${group.name}` : `Collapse ${group.name}`}
              title={collapsed ? `Expand ${group.name}` : `Collapse ${group.name}`}
              onClick={onToggleCollapse}
            >
              {collapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
            </button>
          ) : null}
          {showActions ? (
            <button
              type="button"
              className="group-header-button"
              aria-label={`${group.name} actions`}
              aria-disabled={!canAnyAction}
              title={canAnyAction ? `${group.name} actions` : scopeReason("stacks:deploy")}
              disabled={!canAnyAction}
              onClick={() => {
                setStopConfirm(false);
                setActionsOpen(true);
              }}
            >
              <MoreHorizontal size={16} />
            </button>
          ) : null}
        </div>
      ) : null}

      {showActions ? (
        <Dialog
          open={actionsOpen}
          onClose={closeActions}
          title={`${group.name} actions`}
          className="group-action-dialog"
          footer={
            stopConfirm ? (
              <>
                <Button
                  variant="ghost"
                  onClick={() => setStopConfirm(false)}
                  disabled={pendingAction !== null}
                >
                  Back
                </Button>
                <Button
                  variant="danger"
                  onClick={() => void runAction("stop")}
                  loading={pendingAction === "stop"}
                  disabled={(pendingAction !== null && pendingAction !== "stop") || !canDeploy}
                  aria-disabled={!canDeploy}
                  title={canDeploy ? undefined : scopeReason("stacks:deploy")}
                >
                  <Square size={12} /> Stop stacks
                </Button>
              </>
            ) : (
              <Button variant="ghost" onClick={closeActions} disabled={pendingAction !== null}>
                Close
              </Button>
            )
          }
        >
          {stopConfirm ? (
            <div className="group-action-confirm">
              <p className="group-action-dialog-copy">
                {stackCount > 0
                  ? `This stops ${stackCount} ${stackCount === 1 ? "stack" : "stacks"} on the hosts in ${group.name}.`
                  : `This stops all stacks on the hosts in ${group.name}.`}
              </p>
              <div className="group-action-warning" role="note">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>Running containers will be stopped and stay stopped until you start them again.</span>
              </div>
            </div>
          ) : (
            <div className="group-action-list">
              {GROUP_ACTIONS.map((item) => {
                const allowed = item.scope === "updates:apply" ? canApply : canDeploy;
                const disabled = !allowed || pendingAction !== null;
                const Icon = item.icon;
                return (
                  <button
                    key={item.action}
                    type="button"
                    className="group-action-item"
                    data-action={item.action}
                    disabled={disabled}
                    aria-disabled={!allowed}
                    title={allowed ? undefined : scopeReason(item.scope)}
                    onClick={() => void runAction(item.action)}
                  >
                    <span className="group-action-icon" aria-hidden="true">
                      {pendingAction === item.action ? (
                        <RefreshCw size={14} className="animate-spin" />
                      ) : (
                        <Icon size={14} />
                      )}
                    </span>
                    <span className="group-action-text">
                      <strong>{GROUP_ACTION_LABELS[item.action]} stacks</strong>
                      <small>{item.hint}</small>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </Dialog>
      ) : null}
    </div>
  );
}
