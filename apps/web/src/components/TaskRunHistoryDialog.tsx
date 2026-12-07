import { Link } from "@tanstack/react-router";
import { ChevronDown, History, TriangleAlert } from "lucide-react";
import type { RefObject } from "react";
import type { TaskRunStatus, TaskRunView, TaskTargetStatus } from "@shared/tasks";
import { useTaskRuns } from "../lib/queries";
import { formatDate, relativeTime, shortId, titleCase } from "../lib/format";
import { Badge, Button, Dialog, EmptyState, Skeleton } from "./ui";

type BadgeTone = "default" | "accent" | "success" | "warn" | "danger" | "info";

function runTone(status: TaskRunStatus): BadgeTone {
  if (status === "success") return "success";
  if (status === "partial") return "warn";
  if (status === "failed") return "danger";
  if (status === "running") return "info";
  return "default";
}

function targetTone(status: TaskTargetStatus): BadgeTone {
  if (status === "success") return "success";
  if (status === "failed") return "danger";
  if (status === "running") return "info";
  if (status === "interrupted") return "warn";
  return "default";
}

function duration(run: TaskRunView) {
  if (!run.finishedAt) return run.status === "running" ? "running" : "n/a";
  const elapsed = new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime();
  if (!Number.isFinite(elapsed) || elapsed < 0) return "n/a";
  if (elapsed < 1000) return "<1s";
  const seconds = Math.round(elapsed / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function triggerLabel(trigger: TaskRunView["trigger"]) {
  return trigger === "schedule" ? "Scheduled" : "Manual";
}

function exactTime(value: string) {
  return new Date(value).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function TaskRunHistoryDialog({
  open,
  onClose,
  taskId,
  taskName,
  canRun = true,
  returnFocusRef,
}: {
  open: boolean;
  onClose: () => void;
  taskId: string | null;
  taskName?: string;
  canRun?: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const runs = useTaskRuns(taskId ?? "", open && Boolean(taskId));

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={taskName ? `Run history · ${taskName}` : "Run history"}
      wide
      className="task-history-dialog"
      returnFocusRef={returnFocusRef}
      footer={
        <>
          <Link to="/activity" className="btn btn-ghost btn-sm" style={{ marginRight: "auto" }} onClick={onClose}>
            Open Activity
          </Link>
          <Button variant="ghost" onClick={onClose}>Close</Button>
        </>
      }
    >
      {runs.isLoading ? (
        <div className="task-run-list" aria-label="Loading run history">
          {[0, 1, 2].map((index) => (
            <div className="task-run-skeleton" key={index}>
              <Skeleton className="h-3 w-24" />
              <Skeleton className="h-3 w-40" />
              <Skeleton className="h-3 w-16" />
            </div>
          ))}
        </div>
      ) : runs.isError ? (
        <EmptyState
          icon={<TriangleAlert size={20} />}
          title="Run history could not be loaded"
          description={runs.error instanceof Error ? runs.error.message : "The runs request failed."}
          action={<Button onClick={() => runs.refetch()} loading={runs.isFetching}>Retry</Button>}
        />
      ) : !runs.data?.length ? (
        <EmptyState
          icon={<History size={20} />}
          title="No runs yet"
          description={canRun
            ? "Run this task now or wait for the next scheduled time. Each run lists the stacks it touched."
            : "No runs have been recorded for this task. Scheduled runs appear here with the stacks they touch."}
        />
      ) : (
        <div className="task-run-list">
          {runs.data.map((run) => (
            <details className="task-run" key={run.id}>
              <summary className="task-run-summary">
                <span className="task-run-chevron"><ChevronDown size={13} /></span>
                <Badge tone={runTone(run.status)}>{titleCase(run.status)}</Badge>
                <span className="task-run-main">
                  <strong>{triggerLabel(run.trigger)} run</strong>
                  <span title={formatDate(run.startedAt)}>
                    {formatDate(run.startedAt)} · {duration(run)}
                  </span>
                  {run.summary ? <span className="task-run-brief">{run.summary}</span> : null}
                </span>
                <span className="task-run-target-count">
                  {run.targets.length} target{run.targets.length === 1 ? "" : "s"}
                </span>
              </summary>
              <div className="task-run-body">
                {run.error ? <div className="task-run-error">{run.error}</div> : null}
                {run.targets.length === 0 ? (
                  <div className="task-run-empty">No target rows were recorded for this run.</div>
                ) : (
                  <div className="task-run-targets">
                    {run.targets.map((target) => (
                      <div className="task-run-target" key={target.id}>
                        <div className="task-run-target-head">
                          <strong>{target.stackName}</strong>
                          <Badge tone={targetTone(target.status)}>{titleCase(target.status)}</Badge>
                          <span className="task-run-target-host">{target.hostName || "Unknown host"}</span>
                          <span className="task-run-target-services">
                            {target.services.length ? target.services.join(", ") : "All services"}
                          </span>
                        </div>
                        {target.error ? <div className="task-run-target-error">{target.error}</div> : null}
                        <div className="task-run-target-meta">
                          <span
                            title={target.startedAt
                              ? `Started ${relativeTime(target.startedAt)}${target.finishedAt ? ` · finished ${relativeTime(target.finishedAt)}` : ""}`
                              : undefined}
                          >
                            {target.startedAt ? `Started ${exactTime(target.startedAt)}` : "Not started"}
                            {target.finishedAt ? ` · finished ${exactTime(target.finishedAt)}` : ""}
                          </span>
                          {target.operationId ? (
                            <Link
                              to="/activity"
                              search={{ operation: target.operationId }}
                              className="mono task-run-operation"
                              title="Open this operation in Activity"
                            >
                              Operation {shortId(target.operationId)}
                            </Link>
                          ) : (
                            <span className="mono">No operation</span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </details>
          ))}
        </div>
      )}
    </Dialog>
  );
}
