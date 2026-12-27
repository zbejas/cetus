import { useEffect, useMemo, useRef, useState } from "react";
import { useRouterState } from "@tanstack/react-router";
import {
  CalendarClock,
  Copy,
  History,
  LockKeyhole,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import type { TaskAction, TaskRunStatus, TaskSummary } from "@shared/tasks";
import { TASK_ACTION_LABELS } from "@shared/tasks";
import { ApiError, can, scopeReason } from "../lib/api";
import {
  useDeleteTask,
  useMe,
  useRunTask,
  useSetTaskEnabled,
  useTasks,
} from "../lib/queries";
import {
  browserTimezone,
  emptyScheduleDraft,
  formatTaskDate,
  scheduleFromDraft,
  scheduleText,
  type ScheduleDraft,
} from "../lib/taskSchedule";
import { formatDate, relativeTime, titleCase } from "../lib/format";
import { useToast } from "../components/Toast";
import { TaskEditorDialog, type TaskEditorSeed } from "../components/TaskEditorDialog";
import { TaskRunHistoryDialog } from "../components/TaskRunHistoryDialog";
import { Badge, Button, Dialog, EmptyState, IconButton, Input, PageHeader, Skeleton, Switch } from "../components/ui";

type TaskFilter = "all" | "updates" | "lifecycle" | "inactive";

const TASK_FILTERS: Array<{ id: TaskFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "updates", label: "Updates" },
  { id: "lifecycle", label: "Lifecycle" },
  { id: "inactive", label: "Inactive" },
];

const MIGRATION_KEY = "cetus:tasks-migration-dismissed";

interface EditorState {
  key: string;
  taskId?: string;
  duplicate?: boolean;
  reschedule?: boolean;
  seed?: TaskEditorSeed;
}

interface HistoryState {
  id: string;
  name?: string;
}

interface TaskRecipe {
  key: string;
  name: string;
  description: string;
  action: TaskAction;
  targetMode: "all" | "selected";
  schedule: ScheduleDraft;
}

const RECIPES: TaskRecipe[] = [
  {
    key: "update",
    name: "Nightly fleet update",
    description: "Update images across every stack, with the health gate and rollback on.",
    action: "update",
    targetMode: "all",
    schedule: { ...emptyScheduleDraft(), preset: "daily", time: "04:00" },
  },
  {
    key: "restart",
    name: "Daily container restart",
    description: "Restart the containers in selected stacks at a quiet hour.",
    action: "restart",
    targetMode: "selected",
    schedule: { ...emptyScheduleDraft(), preset: "daily", time: "03:00" },
  },
  {
    key: "start",
    name: "Weekday start",
    description: "Start selected stacks before the workday on Monday through Friday.",
    action: "start",
    targetMode: "selected",
    schedule: { ...emptyScheduleDraft(), preset: "weekly", weekdays: [1, 2, 3, 4, 5], time: "08:00" },
  },
  {
    key: "stop",
    name: "Nightly stop",
    description: "Stop the containers in selected stacks and keep them until the next start.",
    action: "stop",
    targetMode: "selected",
    schedule: { ...emptyScheduleDraft(), preset: "daily", time: "23:00" },
  },
  {
    key: "down",
    name: "Weekend teardown",
    description: "Stop and remove containers and networks for selected stacks. Volumes and stack files stay.",
    action: "down",
    targetMode: "selected",
    schedule: { ...emptyScheduleDraft(), preset: "weekly", weekdays: [0], time: "23:30" },
  },
];

function runTone(status: TaskRunStatus | null): "default" | "success" | "warn" | "danger" | "info" {
  if (status === "success") return "success";
  if (status === "partial") return "warn";
  if (status === "failed") return "danger";
  if (status === "running") return "info";
  return "default";
}

function matchesFilter(task: TaskSummary, filter: TaskFilter) {
  if (filter === "updates") return task.action === "update";
  if (filter === "lifecycle") return task.action !== "update";
  if (filter === "inactive") return !task.enabled || Boolean(task.completedAt);
  return true;
}

function targetSummary(task: TaskSummary) {
  if (task.targetMode === "all") {
    const excluded = task.excludeCount > 0 ? ` · ${task.excludeCount} excluded` : "";
    return `All stacks (${task.targetCount})${excluded}`;
  }
  if (task.targetMode === "group") {
    const excluded = task.excludeCount > 0 ? ` · ${task.excludeCount} excluded` : "";
    return `Host groups (${task.targetCount})${excluded}`;
  }
  const names = task.targetPreview.slice(0, 3).join(", ");
  const more = task.targetCount > 3 ? ` +${task.targetCount - 3}` : "";
  return `${task.targetCount} selected${names ? ` · ${names}${more}` : ""}`;
}

function targetNameList(task: TaskSummary) {
  if (task.targetMode === "group") {
    if (task.targetPreview.length > 0) {
      const names = task.targetPreview.slice(0, 3).join(", ");
      const more = task.targetCount > 3 ? ` +${task.targetCount - 3} more` : "";
      return `${names}${more} from host groups`;
    }
    return `${task.targetCount} stack${task.targetCount === 1 ? "" : "s"} in host groups`;
  }
  if (task.targetPreview.length > 0) {
    const names = task.targetPreview.slice(0, 3).join(", ");
    const more = task.targetCount > 3 ? ` +${task.targetCount - 3} more` : "";
    return `${names}${more}`;
  }
  if (task.targetMode === "all") {
    return `all ${task.targetCount} stack${task.targetCount === 1 ? "" : "s"}`;
  }
  return `${task.targetCount} selected stack${task.targetCount === 1 ? "" : "s"}`;
}

function nextRunText(task: TaskSummary) {
  if (task.completedAt) return "No next run";
  if (!task.enabled) return "Paused";
  return task.nextRunAt ? formatTaskDate(task.nextRunAt, task.schedule.timezone, true) : "Not scheduled";
}

function takeDownTitle(name: string) {
  const trimmed = name.trim();
  return /\bdown$/i.test(trimmed) ? `Take ${trimmed} now?` : `Take ${trimmed} down now?`;
}

export function TasksPage() {
  const tasks = useTasks();
  const me = useMe();
  const toast = useToast();
  const setEnabled = useSetTaskEnabled();
  const removeTask = useDeleteTask();
  const runTask = useRunTask();
  const searchStr = useRouterState({ select: (state) => state.location.searchStr });
  const handledSearch = useRef<string | null>(null);
  const runCancelRef = useRef<HTMLButtonElement>(null);
  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  const listHeadingRef = useRef<HTMLHeadingElement>(null);
  const pageRootRef = useRef<HTMLDivElement>(null);
  const runInvokerRef = useRef<HTMLElement | null>(null);
  const historyReturnRef = useRef<HTMLElement | null>(null);
  const scopes = me.data?.actor.scopes;
  const canRead = can(scopes, "tasks:read");
  const canWrite = can(scopes, "tasks:write");
  const writeReason = scopeReason("tasks:write");
  const [filter, setFilter] = useState<TaskFilter>("all");
  const [search, setSearch] = useState("");
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [history, setHistory] = useState<HistoryState | null>(null);
  const [runTarget, setRunTarget] = useState<TaskSummary | null>(null);
  const [runAck, setRunAck] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<TaskSummary | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [dismissedMigration, setDismissedMigration] = useState<string | null>(() => {
    try {
      return localStorage.getItem(MIGRATION_KEY);
    } catch {
      return null;
    }
  });

  const allTasks = tasks.data?.tasks ?? [];
  const migration = tasks.data?.migration ?? null;
  const showMigration = Boolean(
    migration && (migration.imported > 0 || migration.skipped.length > 0) && dismissedMigration !== migration.at,
  );
  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    return allTasks.filter((task) => {
      if (!matchesFilter(task, filter)) return false;
      if (!term) return true;
      return `${task.name} ${task.description}`.toLowerCase().includes(term);
    });
  }, [allTasks, filter, search]);
  const enabledCount = allTasks.filter((task) => task.enabled && !task.completedAt).length;
  const pausedCompleted = allTasks.filter((task) => !task.enabled || task.completedAt).length;
  const nextTask = useMemo(
    () => [...allTasks]
      .filter((task) => task.enabled && task.nextRunAt)
      .sort((a, b) => new Date(a.nextRunAt!).getTime() - new Date(b.nextRunAt!).getTime())[0] ?? null,
    [allTasks],
  );
  const historyName = history
    ? history.name ?? allTasks.find((task) => task.id === history.id)?.name
    : undefined;

  useEffect(() => {
    if (me.isLoading || !me.data?.actor) return;
    if (!searchStr || handledSearch.current === searchStr) return;
    const params = new URLSearchParams(searchStr);
    const taskId = params.get("task");
    const stackId = params.get("stackId");
    const isNew = params.get("new") === "1";
    if (taskId && canRead) {
      handledSearch.current = searchStr;
      if (canWrite) {
        setEditor({ key: `edit-${taskId}-${Date.now()}`, taskId });
      } else {
        setHistory({ id: taskId });
      }
      clearTaskSearch();
      return;
    }
    if (isNew && canWrite) {
      handledSearch.current = searchStr;
      setEditor({
        key: `new-${stackId ?? "task"}-${Date.now()}`,
        seed: stackId
          ? { stackId, targetMode: "selected", action: "update" }
          : { action: "update" },
      });
      clearTaskSearch();
    }
  }, [searchStr, me.isLoading, me.data, canRead, canWrite]);

  useEffect(() => {
    if (!runTarget) return;
    const frame = window.requestAnimationFrame(() => runCancelRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [runTarget]);

  useEffect(() => {
    if (!deleteTarget) return;
    const frame = window.requestAnimationFrame(() => deleteCancelRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [deleteTarget]);

  function clearTaskSearch() {
    const url = new URL(window.location.href);
    url.search = "";
    window.history.replaceState(window.history.state, "", url);
  }

  function dismissMigration() {
    if (!migration) return;
    setDismissedMigration(migration.at);
    try {
      localStorage.setItem(MIGRATION_KEY, migration.at);
    } catch {
      // Private storage can be unavailable. The banner stays dismissed for this view.
    }
  }

  function openNew() {
    if (!canWrite) return;
    setEditor({ key: `new-${Date.now()}` });
  }

  function openRecipe(recipe: TaskRecipe) {
    if (!canWrite) return;
    setEditor({
      key: `recipe-${recipe.key}-${Date.now()}`,
      seed: {
        name: recipe.name,
        description: recipe.description,
        action: recipe.action,
        targetMode: recipe.targetMode,
        schedule: recipe.schedule,
      },
    });
  }

  function openEdit(task: TaskSummary, reschedule = false) {
    if (!canWrite) return;
    setEditor({
      key: `edit-${task.id}-${Date.now()}`,
      taskId: task.id,
      reschedule: Boolean(reschedule && task.completedAt && task.schedule.kind === "once"),
    });
  }

  function openDuplicate(task: TaskSummary) {
    if (!canWrite) return;
    setEditor({
      key: `duplicate-${task.id}-${Date.now()}`,
      taskId: task.id,
      duplicate: true,
      reschedule: Boolean(task.completedAt && task.schedule.kind === "once"),
    });
  }

  function openHistory(taskId: string, name?: string, returnTo?: Element | null) {
    historyReturnRef.current = returnTo instanceof HTMLElement
      ? returnTo
      : document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setHistory({ id: taskId, name });
  }

  function openDelete(task: TaskSummary) {
    if (!canWrite) return;
    setDeleteError(null);
    setDeleteTarget(task);
  }

  async function toggleTask(task: TaskSummary, enabled: boolean) {
    if (!canWrite) return;
    try {
      await setEnabled.mutateAsync({ id: task.id, enabled });
      toast.success(enabled ? "Task resumed" : "Task paused", task.name);
    } catch (error) {
      toast.error("Task not changed", error instanceof ApiError ? error.message : "The task update failed.");
    }
  }

  function openRun(task: TaskSummary) {
    runInvokerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setRunAck(false);
    setRunError(null);
    setRunTarget(task);
  }

  async function confirmRun() {
    if (!runTarget || (runTarget.action === "down" && !runAck)) return;
    setRunError(null);
    try {
      await runTask.mutateAsync({ id: runTarget.id, confirm: true });
      toast.success(
        "Task started",
        `${runTarget.name} · ${runTarget.targetCount} target${runTarget.targetCount === 1 ? "" : "s"}`,
      );
      setRunTarget(null);
    } catch (error) {
      setRunError(error instanceof ApiError ? error.message : "The task did not start.");
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    setDeleteError(null);
    try {
      await removeTask.mutateAsync(deleteTarget.id);
      toast.success("Task deleted", deleteTarget.name);
      setDeleteTarget(null);
      window.requestAnimationFrame(() => {
        if (listHeadingRef.current) listHeadingRef.current.focus();
        else pageRootRef.current?.focus();
      });
    } catch (error) {
      setDeleteError(error instanceof ApiError ? error.message : "The task could not be deleted.");
    }
  }

  const filterCounts = useMemo(() => {
    const counts: Record<TaskFilter, number> = { all: allTasks.length, updates: 0, lifecycle: 0, inactive: 0 };
    for (const task of allTasks) {
      if (matchesFilter(task, "updates")) counts.updates += 1;
      if (matchesFilter(task, "lifecycle")) counts.lifecycle += 1;
      if (matchesFilter(task, "inactive")) counts.inactive += 1;
    }
    return counts;
  }, [allTasks]);

  const pageActions = (
    <>
      <IconButton
        label="Refresh tasks"
        onClick={() => void tasks.refetch()}
        disabled={tasks.isFetching}
      >
        <RefreshCw size={15} className={tasks.isFetching ? "animate-spin" : undefined} />
      </IconButton>
      <Button
        variant="primary"
        onClick={openNew}
        disabled={!canWrite}
        aria-disabled={!canWrite}
        title={canWrite ? undefined : writeReason}
      >
        <Plus size={14} /> New task
      </Button>
    </>
  );

  return (
    <div ref={pageRootRef} tabIndex={-1} aria-label="Tasks">
      <PageHeader
        title="Tasks"
        description="Scheduled update and lifecycle actions. Each task owns its targets, schedule, and options."
        actions={pageActions}
      />

      {!canWrite ? (
        <div className="task-readonly" role="note">
          <LockKeyhole size={14} />
          <span>Read-only. Creating or changing tasks needs tasks:write.</span>
        </div>
      ) : null}

      {showMigration && migration ? (
        <div className="task-migration" role="status">
          <div className="task-migration-icon"><CalendarClock size={16} /></div>
          <div className="task-migration-copy">
            <strong>
              {migration.imported > 0
                ? `Imported ${migration.imported} schedule${migration.imported === 1 ? "" : "s"} from the previous auto-update settings.`
                : "No schedules were imported from the previous auto-update settings."}
            </strong>
            {migration.skipped.length > 0 ? (
              <>
                <p>Skipped schedules:</p>
                <ul>
                  {migration.skipped.map((warning) => <li key={warning}>{warning}</li>)}
                </ul>
              </>
            ) : (
              <p>
                {canWrite
                  ? "Review the imported tasks, then pause or edit any that should not run."
                  : "Creating or changing tasks needs tasks:write."}
              </p>
            )}
          </div>
          <IconButton label="Dismiss migration report" onClick={dismissMigration}>
            <X size={14} />
          </IconButton>
        </div>
      ) : null}

      <div className="task-summary-strip">
        <div className="task-summary-next">
          <span className="task-summary-label">Next run</span>
          {nextTask ? (
            <p className="task-summary-next-line">
              <strong title={nextTask.name}>{nextTask.name}</strong>
              <small>{formatTaskDate(nextTask.nextRunAt, nextTask.schedule.timezone, true)}</small>
            </p>
          ) : (
            <p className="task-summary-next-line">
              <strong>No upcoming runs</strong>
              <small>Create or resume a task to schedule work.</small>
            </p>
          )}
        </div>
        <div className="task-summary-counts" role="group" aria-label="Task status counts">
          <span><strong>{enabledCount}</strong> enabled</span>
          <span><strong>{pausedCompleted}</strong> inactive</span>
        </div>
      </div>

      <div className="task-toolbar">
        <div className="tabs task-filters" role="group" aria-label="Task filters">
          {TASK_FILTERS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              aria-pressed={filter === entry.id}
              className="tab"
              data-active={filter === entry.id}
              onClick={() => setFilter(entry.id)}
              title={entry.id === "inactive"
                ? "Paused and finished tasks. These can also appear under Updates or Lifecycle."
                : undefined}
            >
              {entry.label}
              {entry.id !== "inactive" ? <span className="tab-count">{filterCounts[entry.id]}</span> : null}
            </button>
          ))}
        </div>
        <search className="task-search" aria-label="Task search">
          <Search size={14} />
          <Input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search tasks"
            aria-label="Search tasks"
          />
        </search>
      </div>

      {tasks.isLoading ? (
        <section className="panel task-list">
          <div className="panel-header">
            <Skeleton className="h-3.5 w-32" />
            <Skeleton className="h-3 w-12" />
          </div>
          {[0, 1, 2].map((index) => (
            <div className="task-row-skeleton" key={index}>
              <Skeleton className="h-5 w-10" />
              <div>
                <Skeleton className="h-3 w-48" />
                <Skeleton className="mt-2 h-2.5 w-72" />
              </div>
              <Skeleton className="h-6 w-20" />
              <Skeleton className="h-3 w-32" />
            </div>
          ))}
        </section>
      ) : tasks.isError ? (
        <section className="panel">
          <EmptyState
            icon={<TriangleAlert size={20} />}
            title="Tasks could not be loaded"
            description={tasks.error instanceof Error ? tasks.error.message : "The tasks request failed."}
            action={<Button onClick={() => tasks.refetch()} loading={tasks.isFetching}>Retry</Button>}
          />
        </section>
      ) : allTasks.length === 0 ? (
        <section className="panel">
          <EmptyState
            icon={<CalendarClock size={22} />}
            title="No scheduled tasks"
            description={canWrite
              ? "Create a task to update images or change container lifecycle on a schedule. Tasks own their target list and options."
              : "No scheduled tasks. This view is read-only; creating tasks needs tasks:write."}
            action={canWrite ? (
              <div className="task-recipes">
                {RECIPES.map((recipe) => {
                  const schedule = scheduleFromDraft(recipe.schedule, browserTimezone());
                  return (
                    <button
                      key={recipe.key}
                      type="button"
                      className="task-recipe"
                      onClick={() => openRecipe(recipe)}
                      disabled={!canWrite}
                      aria-disabled={!canWrite}
                      title={canWrite ? undefined : writeReason}
                    >
                      <span className="task-action-badge" data-action={recipe.action}>{TASK_ACTION_LABELS[recipe.action]}</span>
                      <strong>{recipe.name}</strong>
                      <span>{recipe.description}</span>
                      <small>{schedule ? scheduleText(schedule) : "Choose a schedule"}</small>
                    </button>
                  );
                })}
              </div>
            ) : undefined}
          />
        </section>
      ) : filtered.length === 0 ? (
        <section className="panel">
          <EmptyState
            icon={<Search size={20} />}
            title="No tasks match"
            description="Clear the search or choose another filter."
            action={<Button variant="ghost" onClick={() => { setSearch(""); setFilter("all"); }}>Clear filters</Button>}
          />
        </section>
      ) : (
        <section className="panel task-list" aria-label="Scheduled tasks">
          <div className="panel-header">
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <CalendarClock size={15} color="var(--accent)" />
              <h3 ref={listHeadingRef} tabIndex={-1}>Scheduled tasks</h3>
              <Badge>{filtered.length}</Badge>
            </div>
            <span style={{ color: "var(--muted)", fontSize: 11 }}>
              {enabledCount} enabled
            </span>
          </div>
          <div className="task-list-body" role="list">
            {filtered.map((task) => (
              <TaskRow
                key={task.id}
                task={task}
                canWrite={canWrite}
                canRead={canRead}
                writeReason={writeReason}
                toggling={setEnabled.isPending && setEnabled.variables?.id === task.id}
                onToggle={(enabled) => void toggleTask(task, enabled)}
                onRun={() => openRun(task)}
                onHistory={() => openHistory(task.id, task.name)}
                onEdit={() => openEdit(task)}
                onReschedule={() => openEdit(task, true)}
                onDuplicate={() => openDuplicate(task)}
                onDelete={() => openDelete(task)}
              />
            ))}
          </div>
        </section>
      )}

      {editor ? (
        <TaskEditorDialog
          key={editor.key}
          open
          taskId={editor.taskId}
          duplicate={editor.duplicate}
          reschedule={editor.reschedule}
          seed={editor.seed}
          onClose={() => setEditor(null)}
        />
      ) : null}

      <TaskRunHistoryDialog
        open={Boolean(history)}
        taskId={history?.id ?? null}
        taskName={historyName}
        canRun={canWrite}
        returnFocusRef={historyReturnRef}
        onClose={() => setHistory(null)}
      />

      {runTarget ? (
        <Dialog
          open
          onClose={() => setRunTarget(null)}
          returnFocusRef={runInvokerRef}
          title={runTarget.action === "down" ? takeDownTitle(runTarget.name) : `Run ${runTarget.name} now?`}
          footer={
            <>
              <Button ref={runCancelRef} variant="ghost" onClick={() => setRunTarget(null)} disabled={runTask.isPending} autoFocus>Cancel</Button>
              <Button
                variant={runTarget.action === "down" ? "danger" : "primary"}
                onClick={() => void confirmRun()}
                loading={runTask.isPending}
                disabled={runTarget.targetCount === 0 || (runTarget.action === "down" && !runAck)}
              >
                <Play size={13} /> Run now
              </Button>
            </>
          }
        >
          <div className="task-run-confirm">
            {runTarget.action === "down" ? (
              <p>
                This stops and removes containers and networks on <strong>{targetNameList(runTarget)}</strong>.
                Volumes and stack files stay.
              </p>
            ) : (
              <p>
                This runs <strong>{TASK_ACTION_LABELS[runTarget.action]}</strong> on{" "}
                <strong>{targetNameList(runTarget)}</strong> outside its schedule.
              </p>
            )}
            <div className="task-run-review">
              <div>
                <span>Action</span>
                <span className="task-action-badge" data-action={runTarget.action}>{TASK_ACTION_LABELS[runTarget.action]}</span>
              </div>
              <div>
                <span>Targets</span>
                <strong>{targetNameList(runTarget)}</strong>
              </div>
              <div>
                <span>Schedule</span>
                <strong>{scheduleText(runTarget.schedule)}</strong>
              </div>
            </div>
            {runTarget.targetCount === 0 ? (
              <div className="task-error">This task has no available targets right now.</div>
            ) : null}
            {runTarget.action === "down" ? (
              <label className="task-ack">
                <input type="checkbox" checked={runAck} onChange={(event) => setRunAck(event.target.checked)} />
                <span>
                  I understand this stops and removes containers and networks on{" "}
                  {runTarget.targetCount === 1 ? "1 target" : `${runTarget.targetCount} targets`}.
                </span>
              </label>
            ) : null}
            {runError ? (
              <div className="task-save-error" role="alert">
                <TriangleAlert size={13} /> <span>{runError}</span>
              </div>
            ) : null}
          </div>
        </Dialog>
      ) : null}

      {deleteTarget ? (
        <Dialog
          open
          onClose={() => setDeleteTarget(null)}
          title="Delete task"
          footer={
            <>
              <Button ref={deleteCancelRef} variant="ghost" onClick={() => setDeleteTarget(null)} disabled={removeTask.isPending} autoFocus>Cancel</Button>
              <Button
                variant="danger"
                onClick={() => void confirmDelete()}
                loading={removeTask.isPending}
              >
                <Trash2 size={13} /> Delete task
              </Button>
            </>
          }
        >
          <div className="task-delete-confirm">
            <p>
              Delete <strong>{deleteTarget.name}</strong>? It will stop running and be removed. Stacks and containers
              are not changed. Its run history is deleted too. This cannot be undone. A task that is currently
              running cannot be deleted.
            </p>
            {deleteError ? (
              <div className="task-save-error" role="alert">
                <TriangleAlert size={13} /> <span>{deleteError}</span>
              </div>
            ) : null}
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}

function TaskRow({
  task,
  canWrite,
  canRead,
  writeReason,
  toggling,
  onToggle,
  onRun,
  onHistory,
  onEdit,
  onReschedule,
  onDuplicate,
  onDelete,
}: {
  task: TaskSummary;
  canWrite: boolean;
  canRead: boolean;
  writeReason: string;
  toggling: boolean;
  onToggle: (enabled: boolean) => void;
  onRun: () => void;
  onHistory: () => void;
  onEdit: () => void;
  onReschedule: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const paused = !task.enabled;
  const completed = Boolean(task.completedAt);
  const completedOnce = completed && task.schedule.kind === "once";
  const lastRunLabel = task.lastStatus === "failed" ? "View run" : null;
  return (
    <div className="task-row" role="listitem" data-action={task.action} data-paused={paused || completed}>
      <div className="task-row-switch">
        {completedOnce ? null : (
          <Switch
            checked={task.enabled}
            onChange={onToggle}
            label={task.enabled ? `Pause ${task.name}` : `Resume ${task.name}`}
            disabled={!canWrite || toggling}
            title={canWrite ? (task.enabled ? "Pause task" : "Resume task") : writeReason}
          />
        )}
      </div>
      <div className="task-row-main">
        <div className="task-row-title">
          <button
            type="button"
            className="task-name"
            onClick={onHistory}
            title={`Open run history for ${task.name}`}
            aria-label={`Open run history for ${task.name}`}
          >
            {task.name}
          </button>
          {paused && !completed ? <Badge>Paused</Badge> : null}
          {completed ? (
            <Badge tone={task.lastStatus === "success" ? "success" : "default"}>Finished</Badge>
          ) : null}
          {task.running ? <Badge tone="info">Running</Badge> : null}
          {completedOnce ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="task-reschedule"
              onClick={onReschedule}
              disabled={!canWrite}
              title={canWrite ? `Reschedule ${task.name}` : writeReason}
              aria-label={`Reschedule ${task.name}`}
            >
              <CalendarClock size={12} /> Reschedule
            </Button>
          ) : null}
        </div>
        {task.description ? <div className="task-row-description">{task.description}</div> : null}
        <div className="task-row-targets">{targetSummary(task)}</div>
      </div>
      <div className="task-row-action">
        <span className="task-action-badge" data-action={task.action}>{TASK_ACTION_LABELS[task.action]}</span>
      </div>
      <div className="task-row-schedule">
        <span className="task-cell-label">Schedule</span>
        <span>{scheduleText(task.schedule)}</span>
      </div>
      <div className="task-row-timing">
        <div className="task-timing-cell">
          <span className="task-cell-label">Next</span>
          <span className="task-next">
            {task.nextRunAt && task.enabled && !task.completedAt ? <CalendarClock size={11} /> : null}
            {nextRunText(task)}
          </span>
        </div>
        <div className="task-timing-cell">
          <span className="task-cell-label">Last</span>
          <span className="task-last">
            {task.lastStatus ? (
              <>
                <Badge tone={runTone(task.lastStatus)}>{titleCase(task.lastStatus)}</Badge>
                <span title={formatDate(task.lastRunAt)}>{relativeTime(task.lastRunAt)}</span>
                {lastRunLabel ? (
                  <button type="button" className="task-last-history" onClick={onHistory}>
                    {lastRunLabel}
                  </button>
                ) : null}
              </>
            ) : (
              <span>{task.nextRunAt ? "Not run yet" : task.completedAt ? "No runs recorded" : "Never run"}</span>
            )}
          </span>
        </div>
      </div>
      <div className="task-row-actions">
        <IconButton
          label={`Run ${task.name} now`}
          onClick={onRun}
          disabled={!canWrite || task.targetCount === 0 || task.running}
          title={!canWrite ? writeReason : task.running ? "Task is running" : task.targetCount === 0 ? "No available targets" : "Run now"}
        >
          <Play size={13} />
        </IconButton>
        <IconButton
          label={`History for ${task.name}`}
          onClick={onHistory}
          disabled={!canRead}
          title={canRead ? "Run history" : scopeReason("tasks:read")}
        >
          <History size={13} />
        </IconButton>
        <IconButton
          label={`Edit ${task.name}`}
          onClick={onEdit}
          disabled={!canWrite || task.running}
          title={!canWrite ? writeReason : task.running ? "Task is running" : "Edit task"}
        >
          <Pencil size={13} />
        </IconButton>
        <IconButton
          label={`Duplicate ${task.name}`}
          onClick={onDuplicate}
          disabled={!canWrite}
          title={canWrite ? "Duplicate task" : writeReason}
        >
          <Copy size={13} />
        </IconButton>
        <IconButton
          label={`Delete ${task.name}`}
          onClick={onDelete}
          disabled={!canWrite || task.running}
          title={!canWrite ? writeReason : task.running ? "Task is running" : "Delete task"}
        >
          <Trash2 size={13} />
        </IconButton>
      </div>
    </div>
  );
}
