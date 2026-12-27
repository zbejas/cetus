import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Box,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Globe2,
  Layers,
  Play,
  RefreshCw,
  RotateCw,
  Search,
  Server,
  ShieldCheck,
  Square,
  TriangleAlert,
} from "lucide-react";
import type { StackSummary } from "@shared/types";
import type {
  TaskAction,
  TaskDetail,
  TaskInput,
  TaskPreview,
  TaskSchedule,
  TaskTargetInput,
  TaskTargetMode,
  TaskUpdateOptions,
} from "@shared/tasks";
import {
  DEFAULT_TASK_UPDATE_OPTIONS,
  TASK_ACTION_LABELS,
  normalizeTaskUpdateOptions,
} from "@shared/tasks";
import { api, ApiError } from "../lib/api";
import {
  queryKeys,
  useCreateTask,
  useHostGroups,
  useStacks,
  useTask,
  useUpdateTask,
} from "../lib/queries";
import {
  SCHEDULE_PRESETS,
  TASK_TIMEZONES,
  WEEKDAYS,
  browserTimezone,
  emptyScheduleDraft,
  formatTaskDate,
  isValidTimezone,
  scheduleDraftError,
  scheduleDraftFrom,
  scheduleFromDraft,
  scheduleText,
  wallTimeToInstant,
  type ScheduleDraft,
} from "../lib/taskSchedule";
import { cn } from "../lib/format";
import { useToast } from "./Toast";
import { GroupColorDot } from "./HostGroups";
import { Button, Dialog, EmptyState, Input, Switch } from "./ui";

export interface TaskEditorSeed {
  action?: TaskAction;
  targetMode?: TaskTargetMode;
  stackId?: string;
  name?: string;
  description?: string;
  schedule?: ScheduleDraft;
}

interface ServiceOverride {
  services?: string[];
  excludeServices?: string[];
}

interface EditorState {
  name: string;
  description: string;
  action: TaskAction;
  enabled: boolean;
  targetMode: TaskTargetMode;
  selectedStackIds: string[];
  excludeStackIds: string[];
  selectedGroupIds: string[];
  includeUngrouped: boolean;
  overrides: Record<string, ServiceOverride>;
  schedule: ScheduleDraft;
  timezone: string;
  updateOptions: TaskUpdateOptions;
  fleetExcludedServices: string;
  downAck: boolean;
  downBaselineStackIds: string[];
}

const ACTION_META: Record<TaskAction, { icon: typeof RefreshCw; hint: string }> = {
  update: { icon: RefreshCw, hint: "Pull newer images and recreate selected services." },
  start: { icon: Play, hint: "Start stopped containers." },
  stop: { icon: Square, hint: "Stop running containers and keep them." },
  restart: { icon: RotateCw, hint: "Restart running containers in place." },
  down: { icon: Box, hint: "Remove containers and networks. Keep volumes and files." },
};

const PREVIEW_FALLBACK_SCHEDULE: TaskSchedule = {
  kind: "cron",
  timezone: "UTC",
  onceAt: null,
  intervalMinutes: null,
  cron: "0 4 * * *",
};

function handleRadioGroupKeyDown<T extends string>(
  event: ReactKeyboardEvent<HTMLElement>,
  values: readonly T[],
  disabledValues: readonly T[],
  onSelect: (value: T) => void,
) {
  const keys = ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End", " ", "Enter"];
  if (!keys.includes(event.key)) return;
  const enabled = values.filter((value) => !disabledValues.includes(value));
  if (enabled.length === 0) return;
  const current = (event.target as HTMLElement).closest<HTMLElement>('[role="radio"]');
  const currentValue = current?.dataset.radioValue as T | undefined;
  const currentIndex = currentValue ? enabled.indexOf(currentValue) : -1;

  if (event.key === " " || event.key === "Enter") {
    event.preventDefault();
    if (currentValue && enabled.includes(currentValue)) onSelect(currentValue);
    return;
  }

  event.preventDefault();
  let nextIndex = currentIndex;
  if (event.key === "Home") nextIndex = 0;
  else if (event.key === "End") nextIndex = enabled.length - 1;
  else if (event.key === "ArrowRight" || event.key === "ArrowDown") nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % enabled.length;
  else nextIndex = currentIndex <= 0 ? enabled.length - 1 : currentIndex - 1;

  const next = enabled[nextIndex];
  const container = event.currentTarget;
  onSelect(next);
  window.requestAnimationFrame(() => {
    container.querySelector<HTMLElement>(`[data-radio-value="${next}"]`)?.focus();
  });
}

function stateFromSeed(seed: TaskEditorSeed | undefined): EditorState {
  const selected = seed?.stackId ? [seed.stackId] : [];
  return {
    name: seed?.name ?? "",
    description: seed?.description ?? "",
    action: seed?.action ?? "update",
    enabled: true,
    targetMode: selected.length > 0 ? "selected" : seed?.targetMode ?? "all",
    selectedStackIds: selected,
    excludeStackIds: [],
    selectedGroupIds: [],
    includeUngrouped: false,
    overrides: {},
    schedule: seed?.schedule ?? emptyScheduleDraft(),
    timezone: browserTimezone(),
    updateOptions: { ...DEFAULT_TASK_UPDATE_OPTIONS, excludeServices: [] },
    fleetExcludedServices: "",
    downAck: false,
    downBaselineStackIds: [],
  };
}

function copyTaskName(name: string) {
  const prefix = "Copy of ";
  return `${prefix}${name.slice(0, Math.max(0, 120 - prefix.length))}`;
}

function stateFromTask(task: TaskDetail, duplicate: boolean, reschedule = false): EditorState {
  const overrides: Record<string, ServiceOverride> = {};
  for (const target of task.targets) {
    if (!target.stackId) continue;
    overrides[target.stackId] = {
      services: target.services,
      excludeServices: target.excludeServices,
    };
  }
  const updateOptions = normalizeTaskUpdateOptions(task.updateOptions ?? DEFAULT_TASK_UPDATE_OPTIONS);
  return {
    name: duplicate ? copyTaskName(task.name) : task.name,
    description: task.description ?? "",
    action: task.action,
    enabled: reschedule ? true : task.enabled,
    targetMode: task.targetMode,
    selectedStackIds: task.targets.map((target) => target.stackId).filter(Boolean),
    excludeStackIds: task.excludeStackIds ?? [],
    selectedGroupIds: task.groupIds ?? [],
    includeUngrouped: task.includeUngrouped ?? false,
    overrides,
    schedule: scheduleDraftFrom(task.schedule),
    timezone: task.schedule.timezone || browserTimezone(),
    updateOptions,
    fleetExcludedServices: updateOptions.excludeServices.join(", "),
    downAck: task.action === "down" && !duplicate,
    downBaselineStackIds: task.action === "down" ? task.targets.map((target) => target.stackId) : [],
  };
}

function parseServiceNames(value: string) {
  return Array.from(new Set(value.split(/[\s,]+/).map((entry) => entry.trim()).filter(Boolean)));
}

function buildTaskInput(state: EditorState, schedule: TaskSchedule, expectedUpdatedAt?: string): TaskInput {
  const targets: TaskTargetInput[] = state.targetMode === "selected"
    ? state.selectedStackIds.map((stackId) => {
        if (state.action === "down") {
          return { stackId, services: [], excludeServices: [] };
        }
        const override = state.overrides[stackId];
        return {
          stackId,
          ...(override?.services !== undefined ? { services: override.services } : {}),
          ...(override?.excludeServices !== undefined ? { excludeServices: override.excludeServices } : {}),
        };
      })
    : [];

  const updateOptions = state.action === "update"
    ? {
        ...state.updateOptions,
        excludeServices: parseServiceNames(state.fleetExcludedServices),
      }
    : undefined;

  return {
    name: state.name.trim(),
    description: state.description.trim(),
    action: state.action,
    enabled: state.enabled,
    targetMode: state.targetMode,
    targets,
    excludeStackIds: state.targetMode === "selected" ? [] : state.excludeStackIds,
    groupIds: state.targetMode === "group" ? state.selectedGroupIds : [],
    includeUngrouped: state.targetMode === "group" ? state.includeUngrouped : false,
    schedule,
    ...(state.action === "down" ? { acknowledged: state.downAck } : {}),
    ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
    ...(updateOptions ? { updateOptions } : {}),
  };
}

function groupStacks(stacks: StackSummary[]) {
  const groups = new Map<string, { hostId: string; hostName: string; hostKind: StackSummary["hostKind"]; stacks: StackSummary[] }>();
  for (const stack of stacks) {
    const existing = groups.get(stack.hostId);
    if (existing) existing.stacks.push(stack);
    else groups.set(stack.hostId, { hostId: stack.hostId, hostName: stack.hostName, hostKind: stack.hostKind, stacks: [stack] });
  }
  return Array.from(groups.values()).sort((a, b) => a.hostName.localeCompare(b.hostName));
}

function includedServiceNames(override: ServiceOverride | undefined, allNames: string[]) {
  const allowed = override?.services?.length ? new Set(override.services) : null;
  const excluded = new Set(override?.excludeServices ?? []);
  return new Set(allNames.filter((name) => allowed ? allowed.has(name) : !excluded.has(name)));
}

function servicesSummary(override: ServiceOverride | undefined) {
  if (override?.services?.length) return `${override.services.length} selected`;
  if (override?.excludeServices?.length) return `${override.excludeServices.length} excluded`;
  return "All services";
}

export function TaskEditorDialog({
  open,
  onClose,
  taskId,
  duplicate = false,
  reschedule = false,
  seed,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  taskId?: string | null;
  duplicate?: boolean;
  reschedule?: boolean;
  seed?: TaskEditorSeed;
  onSaved?: (task: TaskDetail, mode: "created" | "updated") => void;
}) {
  const taskQuery = useTask(taskId ?? "", Boolean(taskId));
  const task = taskQuery.data;
  const dirtyRef = useRef(false);
  const discardRef = useRef(false);
  const wasOpenRef = useRef(false);
  const [discard, setDiscard] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      dirtyRef.current = false;
      discardRef.current = false;
      setDiscard(false);
      setBusy(false);
    }
    wasOpenRef.current = open;
  }, [open]);

  function setDirtyState(value: boolean) {
    dirtyRef.current = value;
  }

  function setDiscardState(value: boolean) {
    discardRef.current = value;
    setDiscard(value);
  }

  function requestClose() {
    if (busy) return;
    if (discardRef.current) {
      setDiscardState(false);
      return;
    }
    if (dirtyRef.current) {
      setDiscardState(true);
      return;
    }
    onClose();
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      onRequestClose={requestClose}
      title={taskId ? (duplicate ? "Duplicate task" : reschedule ? "Reschedule task" : "Edit task") : "New task"}
      wide
      className="task-editor-dialog"
    >
      {taskId && taskQuery.isLoading ? (
        <TaskEditorLoading />
      ) : taskId && taskQuery.isError ? (
        <EmptyState
          icon={<TriangleAlert size={20} />}
          title="Task could not be loaded"
          description={taskQuery.error instanceof Error ? taskQuery.error.message : "The task detail request failed."}
          action={
            <div style={{ display: "flex", gap: 8 }}>
              <Button onClick={() => void taskQuery.refetch()} loading={taskQuery.isFetching}>Retry</Button>
              <Button variant="ghost" onClick={onClose}>Close</Button>
            </div>
          }
        />
      ) : taskId && !task ? (
        <TaskEditorLoading />
      ) : (
        <TaskEditorForm
          open={open}
          task={task}
          duplicate={duplicate}
          reschedule={reschedule}
          seed={seed}
          onClose={onClose}
          onRequestClose={requestClose}
          onSaved={onSaved}
          onDirtyChange={setDirtyState}
          onBusyChange={setBusy}
          discard={discard}
          onDiscardChange={setDiscardState}
        />
      )}
    </Dialog>
  );
}

function TaskEditorLoading() {
  return (
    <div className="task-editor-loading" role="status">
      <span className="task-editor-loading-icon"><CalendarClock size={18} /></span>
      <div>
        <strong>Loading task</strong>
        <span>Reading the current schedule and targets.</span>
      </div>
    </div>
  );
}

function TaskEditorForm({
  open,
  task,
  duplicate,
  reschedule,
  seed,
  onClose,
  onRequestClose,
  onSaved,
  onDirtyChange,
  onBusyChange,
  discard,
  onDiscardChange,
}: {
  open: boolean;
  task?: TaskDetail;
  duplicate: boolean;
  reschedule: boolean;
  seed?: TaskEditorSeed;
  onClose: () => void;
  onRequestClose: () => void;
  onSaved?: (task: TaskDetail, mode: "created" | "updated") => void;
  onDirtyChange: (value: boolean) => void;
  onBusyChange: (value: boolean) => void;
  discard: boolean;
  onDiscardChange: (value: boolean) => void;
}) {
  const toast = useToast();
  const stacksQuery = useStacks();
  const groupsQuery = useHostGroups();
  const createTask = useCreateTask();
  const updateTask = useUpdateTask();
  const [state, setState] = useState<EditorState>(() => task ? stateFromTask(task, duplicate, reschedule) : stateFromSeed(seed));
  const [targetSearch, setTargetSearch] = useState("");
  const [preview, setPreview] = useState<TaskPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [nameTouched, setNameTouched] = useState(false);
  const [scheduleTouched, setScheduleTouched] = useState(false);
  const [graceTouched, setGraceTouched] = useState(false);
  const [hydrated, setHydrated] = useState(Boolean(!task));
  const [showAllTargets, setShowAllTargets] = useState(false);
  const requestSeq = useRef(0);
  const formRef = useRef<HTMLFormElement>(null);
  const summaryRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const onceRef = useRef<HTMLInputElement>(null);
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const hadDiscardRef = useRef(false);
  const baselineRef = useRef<string | null>(null);
  const onDirtyChangeRef = useRef(onDirtyChange);
  const stacks = stacksQuery.data ?? [];
  const hostGroups = groupsQuery.data ?? [];
  const completedOnce = Boolean(task?.completedAt && task.schedule.kind === "once");
  const browserZone = browserTimezone();

  const stateKey = useMemo(() => JSON.stringify(state), [state]);
  const stateKeyRef = useRef(stateKey);
  stateKeyRef.current = stateKey;
  onDirtyChangeRef.current = onDirtyChange;
  if (baselineRef.current === null) baselineRef.current = stateKey;

  useEffect(() => {
    if (!open) return;
    baselineRef.current = stateKeyRef.current;
    onDirtyChangeRef.current(false);
  }, [open]);

  useEffect(() => {
    if (!task || hydrated) return;
    const next = stateFromTask(task, duplicate, reschedule);
    setState(next);
    baselineRef.current = JSON.stringify(next);
    onDirtyChangeRef.current(false);
    setHydrated(true);
    // Hydration is tied to the first loaded detail for this mounted dialog.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task]);

  useEffect(() => {
    onDirtyChangeRef.current(stateKey !== baselineRef.current);
  }, [stateKey]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      if (completedOnce) onceRef.current?.focus();
      else nameRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [completedOnce]);

  useEffect(() => {
    if (discard) {
      hadDiscardRef.current = true;
      const frame = window.requestAnimationFrame(() => keepEditingRef.current?.focus());
      return () => window.cancelAnimationFrame(frame);
    }
    if (!hadDiscardRef.current) return;
    hadDiscardRef.current = false;
    const frame = window.requestAnimationFrame(() => cancelRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [discard]);

  const allowPastOnce = Boolean(task?.completedAt && !reschedule && !state.enabled);
  const schedule = useMemo(
    () => scheduleFromDraft(state.schedule, state.timezone, allowPastOnce),
    [state.schedule, state.timezone, allowPastOnce],
  );
  const scheduleError = scheduleDraftError(state.schedule, state.timezone, allowPastOnce);
  const input = useMemo(
    () => schedule ? buildTaskInput(state, schedule, task?.id && !duplicate ? task.updatedAt : undefined) : null,
    [state, schedule, task?.id, task?.updatedAt, duplicate],
  );
  const previewSignature = useMemo(() => JSON.stringify({
    action: state.action,
    enabled: state.enabled,
    targetMode: state.targetMode,
    selectedStackIds: state.selectedStackIds,
    excludeStackIds: state.excludeStackIds,
    selectedGroupIds: state.selectedGroupIds,
    includeUngrouped: state.includeUngrouped,
    overrides: state.overrides,
    schedule,
    updateOptions: state.action === "update"
      ? { ...state.updateOptions, excludeServices: parseServiceNames(state.fleetExcludedServices) }
      : null,
  }), [
    state.action,
    state.enabled,
    state.targetMode,
    state.selectedStackIds,
    state.excludeStackIds,
    state.selectedGroupIds,
    state.includeUngrouped,
    state.overrides,
    state.updateOptions,
    state.fleetExcludedServices,
    schedule,
  ]);
  const previewInput = useMemo(
    () => ({
      ...buildTaskInput(state, schedule ?? PREVIEW_FALLBACK_SCHEDULE),
      name: "Task preview",
      description: "",
    }),
    // The signature carries every field the preview depends on, so typing a name
    // or description does not rebuild the request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [previewSignature],
  );

  useEffect(() => {
    if (!open) return;
    const key = previewSignature;
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    setPreviewLoading(true);
    const timer = window.setTimeout(() => {
      api.previewTask(previewInput)
        .then((result) => {
          if (requestSeq.current !== seq) return;
          setPreview(result);
          setPreviewError(null);
          setPreviewKey(key);
        })
        .catch((error) => {
          if (requestSeq.current !== seq) return;
          setPreview(null);
          setPreviewError(error instanceof ApiError ? error.message : "The preview request failed.");
          setPreviewKey(null);
        })
        .finally(() => {
          if (requestSeq.current === seq) setPreviewLoading(false);
        });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [previewInput, previewSignature, open]);

  const groupScopedStacks = useMemo(() => {
    if (state.targetMode !== "group") return stacks;
    return stacks.filter((stack) => {
      if (!stack.groupId) return state.includeUngrouped;
      return state.selectedGroupIds.includes(stack.groupId);
    });
  }, [stacks, state.targetMode, state.selectedGroupIds, state.includeUngrouped]);
  const filteredStacks = useMemo(() => {
    const term = targetSearch.trim().toLowerCase();
    if (!term) return groupScopedStacks;
    return groupScopedStacks.filter((stack) =>
      `${stack.displayName} ${stack.name} ${stack.hostName} ${stack.tags.join(" ")}`.toLowerCase().includes(term),
    );
  }, [groupScopedStacks, targetSearch]);
  const stackGroups = useMemo(() => groupStacks(filteredStacks), [filteredStacks]);
  const previewFresh = Boolean(preview) && previewKey === previewSignature;
  const previewTargets = useMemo(() => new Map((preview?.targets ?? []).map((target) => [target.stackId, target])), [preview]);
  const unavailableTargets = previewFresh ? (preview?.targets ?? []).filter((target) => !target.available) : [];
  const groupIncludedFallback = groupScopedStacks.filter((stack) => !state.excludeStackIds.includes(stack.id)).length;
  const allIncludedFallback = Math.max(0, stacks.length - state.excludeStackIds.length);
  const selectedCount = state.targetMode === "selected"
    ? state.selectedStackIds.length
    : previewFresh
      ? preview!.targets.length
      : state.targetMode === "group"
        ? groupIncludedFallback
        : allIncludedFallback;
  const resolvedTargetCount = previewFresh
    ? preview!.targets.length
    : state.targetMode === "group"
      ? groupIncludedFallback
      : allIncludedFallback;
  const selectedGroupCountLabel = `${state.selectedGroupIds.length} ${state.selectedGroupIds.length === 1 ? "group" : "groups"}${state.includeUngrouped ? " + Ungrouped" : ""}`;
  const groupCardSmall = previewFresh && (state.selectedGroupIds.length > 0 || state.includeUngrouped)
    ? `${preview!.targets.length} included`
    : selectedGroupCountLabel;
  const warnings = previewFresh ? preview?.warnings ?? [] : [];
  const nextRuns = !scheduleError && previewFresh ? preview?.nextRuns ?? [] : [];
  const graceError = state.action === "update" && (state.updateOptions.healthGraceSeconds < 10 || state.updateOptions.healthGraceSeconds > 600)
    ? "Health grace must be between 10 and 600 seconds."
    : null;
  const nameError = state.name.trim() ? null : "Give the task a name.";
  const groupSelectionMissing = state.targetMode === "group" && state.selectedGroupIds.length === 0 && !state.includeUngrouped;
  const targetError = state.targetMode === "selected" && state.selectedStackIds.length === 0
    ? "Choose at least one stack."
    : groupSelectionMissing
      ? "Choose at least one host group or Ungrouped."
      : (state.targetMode === "all" || state.targetMode === "group")
        && resolvedTargetCount === 0
        && (
          previewFresh
          || (stacksQuery.isSuccess && (state.targetMode === "all" || groupsQuery.isSuccess))
        )
        ? "This task needs at least one resolved stack."
        : null;
  const downError = state.action === "down" && !state.downAck
    ? "Acknowledge this action before saving."
    : null;
  const validationError = nameError ?? targetError ?? scheduleError ?? downError ?? graceError;
  const showNameError = Boolean(nameError) && (attempted || nameTouched);
  const showTargetError = Boolean(targetError) && attempted;
  const showScheduleError = Boolean(scheduleError) && (attempted || scheduleTouched);
  const timezoneInvalid = !state.timezone.trim() || !isValidTimezone(state.timezone.trim());
  const scheduleControlInvalid = showScheduleError && !timezoneInvalid;
  const showTimezoneError = showScheduleError && timezoneInvalid;
  const showDownError = Boolean(downError) && attempted;
  const showGraceError = Boolean(graceError) && (attempted || graceTouched);
  const busy = createTask.isPending || updateTask.isPending;
  useEffect(() => {
    onBusyChange(busy);
  }, [busy, onBusyChange]);
  const editing = Boolean(task?.id) && !duplicate;
  const onceZone = state.timezone.trim();
  const onceInstant = state.schedule.preset === "once" && state.schedule.onceAt && !timezoneInvalid
    ? wallTimeToInstant(state.schedule.onceAt, onceZone)
    : null;
  const unavailableWarning = unavailableTargets.length > 0
    ? `${unavailableTargets.length} target${unavailableTargets.length === 1 ? " is" : "s are"} offline and will be skipped if still offline at run time.`
    : null;
  const visibleTargets = preview ? (showAllTargets ? preview.targets : preview.targets.slice(0, 8)) : [];
  const previewTargetSummary = state.targetMode === "all"
    ? "All stacks"
    : state.targetMode === "group"
      ? `Host groups${state.selectedGroupIds.length > 0 || state.includeUngrouped ? ` (${state.selectedGroupIds.length}${state.includeUngrouped ? " + Ungrouped" : ""})` : ""}`
      : "Selected stacks";

  function patch<K extends keyof EditorState>(key: K, value: EditorState[K]) {
    setState((current) => ({ ...current, [key]: value }));
  }

  function updateSchedule(next: Partial<ScheduleDraft>) {
    setScheduleTouched(true);
    setState((current) => {
      const schedule: ScheduleDraft = { ...current.schedule, ...next };
      if ("onceAt" in next || (next.preset !== undefined && next.preset !== "once")) {
        delete schedule.onceAtInstant;
      }
      return { ...current, schedule };
    });
  }

  function chooseAction(action: TaskAction) {
    setState((current) => ({
      ...current,
      action,
      targetMode: action === "down" ? "selected" : current.targetMode,
      downAck: action === current.action ? current.downAck : false,
    }));
    setTargetSearch("");
  }

  function setPreset(preset: ScheduleDraft["preset"]) {
    updateSchedule({ preset });
  }

  function toggleStack(stackId: string) {
    setState((current) => {
      if (current.targetMode !== "selected") {
        const excluded = current.excludeStackIds.includes(stackId)
          ? current.excludeStackIds.filter((id) => id !== stackId)
          : [...current.excludeStackIds, stackId];
        return { ...current, excludeStackIds: excluded };
      }
      const selected = current.selectedStackIds.includes(stackId)
        ? current.selectedStackIds.filter((id) => id !== stackId)
        : [...current.selectedStackIds, stackId];
      const overrides = { ...current.overrides };
      if (!selected.includes(stackId)) delete overrides[stackId];
      const grows = current.action === "down"
        && !current.selectedStackIds.includes(stackId)
        && !current.downBaselineStackIds.includes(stackId);
      return {
        ...current,
        selectedStackIds: selected,
        overrides,
        downAck: grows ? false : current.downAck,
      };
    });
  }

  function toggleGroup(groupId: string) {
    setState((current) => {
      const selected = current.selectedGroupIds.includes(groupId)
        ? current.selectedGroupIds.filter((id) => id !== groupId)
        : [...current.selectedGroupIds, groupId];
      return { ...current, selectedGroupIds: selected };
    });
  }

  function setServiceOverride(stackId: string, override: ServiceOverride) {
    setState((current) => ({ ...current, overrides: { ...current.overrides, [stackId]: override } }));
  }

  function toggleWeekday(day: number) {
    setScheduleTouched(true);
    setState((current) => {
      const weekdays = current.schedule.weekdays.includes(day)
        ? current.schedule.weekdays.filter((entry) => entry !== day)
        : [...current.schedule.weekdays, day].sort((a, b) => a - b);
      if (weekdays.length === 0) return current;
      return { ...current, schedule: { ...current.schedule, weekdays } };
    });
  }

  async function save() {
    if (!input) return;
    setSaveError(null);
    try {
      const saved = editing && task
        ? await updateTask.mutateAsync({ id: task.id, input })
        : await createTask.mutateAsync(input);
      toast.success(
        editing ? "Task updated" : "Task created",
        `${saved.name} · ${scheduleText(saved.schedule)}`,
      );
      onSaved?.(saved, editing ? "updated" : "created");
      onDirtyChange(false);
      onClose();
    } catch (error) {
      setSaveError(error instanceof ApiError ? error.message : "The task could not be saved.");
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (validationError || !input) {
      setAttempted(true);
      window.requestAnimationFrame(() => {
        const firstInvalid = formRef.current?.querySelector<HTMLElement>("[data-task-invalid='true']");
        if (firstInvalid) firstInvalid.focus();
        else summaryRef.current?.focus();
      });
      return;
    }
    void save();
  }

  return (
    <form ref={formRef} className="task-editor-form" onSubmit={submit} noValidate>
      <div className="task-editor-layout">
        <div className="task-editor-main">
          <section className="task-section">
            <div className="task-section-head">
              <div>
                <h4>Basics</h4>
                <p>Name the task and describe what it should do.</p>
              </div>
              <div className="task-section-enabled">
                <span className="help">Enabled</span>
                <Switch
                  checked={state.enabled}
                  onChange={(value) => patch("enabled", value)}
                  label="Task enabled"
                />
              </div>
            </div>
            <div className="task-fields">
              <div className="field" style={{ gridColumn: "1 / -1" }}>
                <label className="label" htmlFor="task-name">
                  Name <span aria-hidden="true">*</span>
                </label>
                <Input
                  ref={nameRef}
                  id="task-name"
                  value={state.name}
                  onChange={(event) => patch("name", event.target.value)}
                  onBlur={() => setNameTouched(true)}
                  placeholder="Nightly fleet update"
                  maxLength={120}
                  required
                  autoFocus
                  aria-invalid={showNameError ? "true" : "false"}
                  aria-describedby={showNameError ? "task-name-error" : undefined}
                  data-task-invalid={nameError ? "true" : undefined}
                />
                {showNameError ? (
                  <span className="help task-error" id="task-name-error" role={attempted ? undefined : "status"}>
                    <TriangleAlert size={12} /> {nameError}
                  </span>
                ) : null}
              </div>
              <div className="field" style={{ gridColumn: "1 / -1" }}>
                <label className="label" htmlFor="task-description">Description</label>
                <textarea
                  id="task-description"
                  className="textarea"
                  style={{ minHeight: 72 }}
                  value={state.description}
                  onChange={(event) => patch("description", event.target.value)}
                  placeholder="Pull new images every night and wait for healthy containers."
                  maxLength={500}
                />
              </div>
            </div>
          </section>

          <section className="task-section">
            <div className="task-section-head">
              <div>
                <h4>Action</h4>
                <p>Every task runs one action across its targets.</p>
              </div>
            </div>
            <div
              className="task-action-grid"
              role="radiogroup"
              aria-label="Task action"
              onKeyDown={(event) => handleRadioGroupKeyDown(
                event,
                Object.keys(ACTION_META) as TaskAction[],
                [],
                chooseAction,
              )}
            >
              {(Object.keys(ACTION_META) as TaskAction[]).map((action) => {
                const Icon = ACTION_META[action].icon;
                return (
                  <button
                    key={action}
                    type="button"
                    role="radio"
                    aria-checked={state.action === action}
                    tabIndex={state.action === action ? 0 : -1}
                    className="task-action-choice"
                    data-action={action}
                    data-active={state.action === action}
                    data-radio-value={action}
                    onClick={() => chooseAction(action)}
                  >
                    <span className="task-action-choice-icon"><Icon size={15} /></span>
                    <strong>{TASK_ACTION_LABELS[action]}</strong>
                    <small>{ACTION_META[action].hint}</small>
                  </button>
                );
              })}
            </div>
            {state.action === "down" ? (
              <div className="task-danger-note">
                <TriangleAlert size={14} />
                <span>
                  This action stops and removes containers and networks. Volumes and stack files stay on disk. It
                  always targets explicit stacks.
                </span>
              </div>
            ) : null}
          </section>

          <section className="task-section">
            <div className="task-section-head">
              <div>
                <h4>Targets</h4>
                <p>One task owns its target list. There is no fleet default or inherited schedule.</p>
              </div>
              <span className="chip">{selectedCount} {selectedCount === 1 ? "stack" : "stacks"}</span>
            </div>

            <span id="task-target-mode-help" className="sr-only">
              All stacks includes every stack, including stacks added later. Host groups resolves targets live from the selected host groups, including hosts and stacks added later. Selected stacks uses only the stacks you choose.
            </span>
            <div
              className="task-target-modes"
              role="radiogroup"
              aria-label="Target mode"
              aria-invalid={showTargetError ? "true" : "false"}
              aria-describedby={`task-target-mode-help${showTargetError ? " task-target-error" : ""}`}
              onKeyDown={(event) => handleRadioGroupKeyDown(
                event,
                ["all", "group", "selected"] as TaskTargetMode[],
                state.action === "down" ? ["all", "group"] : [],
                (mode) => patch("targetMode", mode),
              )}
            >
              <button
                type="button"
                role="radio"
                aria-checked={state.targetMode === "all"}
                tabIndex={state.targetMode === "all" ? 0 : -1}
                className="task-target-mode"
                data-active={state.targetMode === "all"}
                data-radio-value="all"
                data-task-invalid={targetError && state.targetMode === "all" ? "true" : undefined}
                disabled={state.action === "down"}
                title={state.action === "down" ? "This action requires explicit stack selection." : undefined}
                onClick={() => patch("targetMode", "all")}
              >
                <strong>All stacks</strong>
                <span>Every visible stack, including stacks added later.</span>
                <small>{state.action === "down" ? "Requires selected stacks." : `${allIncludedFallback} included`}</small>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={state.targetMode === "group"}
                tabIndex={state.targetMode === "group" ? 0 : -1}
                className="task-target-mode"
                data-active={state.targetMode === "group"}
                data-radio-value="group"
                data-task-invalid={targetError && state.targetMode === "group" ? "true" : undefined}
                disabled={state.action === "down"}
                title={state.action === "down" ? "This action requires explicit stack selection." : undefined}
                onClick={() => patch("targetMode", "group")}
              >
                <strong>Host groups</strong>
                <span>Live targets by host group. New hosts and stacks join automatically.</span>
                <small>{state.action === "down" ? "Requires selected stacks." : groupCardSmall}</small>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={state.targetMode === "selected"}
                tabIndex={state.targetMode === "selected" ? 0 : -1}
                className="task-target-mode"
                data-active={state.targetMode === "selected"}
                data-radio-value="selected"
                data-task-invalid={targetError && state.targetMode === "selected" ? "true" : undefined}
                onClick={() => patch("targetMode", "selected")}
              >
                <strong>Selected stacks</strong>
                <span>Choose exact stacks and optional service subsets.</span>
                <small>{state.selectedStackIds.length} selected</small>
              </button>
            </div>

            {task?.targets.some((target) => !target.stackId) ? (
              <div className="task-note">
                <TriangleAlert size={14} />
                <span>A saved target is no longer indexed. Choose a replacement before saving if you want to keep this task scoped.</span>
              </div>
            ) : null}

            {state.targetMode === "group" ? (
              groupsQuery.isLoading && hostGroups.length === 0 ? (
                <div className="task-picker-empty">Loading host groups.</div>
              ) : groupsQuery.isError && hostGroups.length === 0 ? (
                <div className="task-picker-empty">
                  Host groups could not be loaded.{" "}
                  {groupsQuery.error instanceof Error ? groupsQuery.error.message : ""}
                </div>
              ) : (
                <div className="task-picker" role="group" aria-label="Host group targets">
                  <div className="task-picker-note">
                    <Layers size={13} /> Groups resolve at run time. Hosts and stacks added to these groups join automatically. Uncheck a stack below to exclude it.
                  </div>
                  {hostGroups.length === 0 ? (
                    <div style={{ padding: "10px", color: "var(--muted)", fontSize: 11.5 }}>
                      No named host groups defined. You can still target Ungrouped hosts.
                    </div>
                  ) : hostGroups.map((group) => (
                    <div className="task-stack-group" key={group.id}>
                      <div className="task-stack-row">
                        <label className="task-check">
                          <input
                            type="checkbox"
                            checked={state.selectedGroupIds.includes(group.id)}
                            onChange={() => toggleGroup(group.id)}
                            aria-label={`Target group ${group.name}`}
                          />
                          <span>
                            <strong style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                              <GroupColorDot color={group.color} size={9} /> {group.name}
                            </strong>
                            <small>
                              {group.hostCount} {group.hostCount === 1 ? "host" : "hosts"} · {group.stackCount} {group.stackCount === 1 ? "stack" : "stacks"}
                            </small>
                          </span>
                        </label>
                      </div>
                    </div>
                  ))}
                  <div className="task-stack-group">
                    <div className="task-stack-row">
                      <label className="task-check">
                        <input
                          type="checkbox"
                          checked={state.includeUngrouped}
                          onChange={(event) => patch("includeUngrouped", event.target.checked)}
                          aria-label="Include Ungrouped hosts"
                        />
                        <span>
                          <strong style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                            <GroupColorDot color={null} size={9} /> Ungrouped
                          </strong>
                          <small>Hosts not assigned to a group</small>
                        </span>
                      </label>
                    </div>
                  </div>
                </div>
              )
            ) : null}

            <search className="task-target-search" aria-label="Stack search">
              <Search size={14} />
              <Input
                type="search"
                value={targetSearch}
                onChange={(event) => setTargetSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.preventDefault();
                }}
                placeholder={state.targetMode === "selected" ? "Search stacks to include" : "Search stacks to exclude"}
                aria-label="Search stacks"
              />
            </search>

            {showTargetError ? (
              <div className="task-error" id="task-target-error">
                <TriangleAlert size={12} /> {targetError}
              </div>
            ) : null}

            {groupSelectionMissing ? (
              <div className="task-picker-empty">Choose a host group above, then optionally exclude individual stacks.</div>
            ) : stacksQuery.isLoading && stacks.length === 0 ? (
              <div className="task-picker-empty">Loading stacks.</div>
            ) : stacksQuery.isError && stacks.length === 0 ? (
              <div className="task-picker-empty">
                Stacks could not be loaded. {stacksQuery.error instanceof Error ? stacksQuery.error.message : ""}
              </div>
            ) : stackGroups.length === 0 ? (
              <div className="task-picker-empty">
                {state.targetMode === "group" && !targetSearch.trim()
                  ? "No stacks in the selected host groups."
                  : "No stacks match this search."}
              </div>
            ) : (
              <div className="task-picker">
                {state.targetMode === "all" ? (
                  <div className="task-picker-note">
                    <Layers size={13} /> New stacks are included automatically. Uncheck a stack to keep it out of this task.
                  </div>
                ) : null}
                {stackGroups.map((group) => (
                  <div className="task-stack-group" key={group.hostId}>
                    <div className="task-stack-host">
                      <span><Server size={12} /> {group.hostName}</span>
                      <small>{group.hostKind === "worker" ? "Worker" : "Manager"}</small>
                    </div>
                    {group.stacks.map((stack) => {
                      const included = state.targetMode === "selected"
                        ? state.selectedStackIds.includes(stack.id)
                        : !state.excludeStackIds.includes(stack.id);
                      const previewTarget = previewTargets.get(stack.id);
                      return (
                        <div className="task-stack-block" key={stack.id}>
                          <div className="task-stack-row">
                            <label className="task-check">
                              <input
                                type="checkbox"
                                checked={included}
                                onChange={() => toggleStack(stack.id)}
                              />
                              <span>
                                <strong>{stack.displayName}</strong>
                                <small>{stack.name} · {stack.serviceCount} services</small>
                              </span>
                            </label>
                            {previewTarget && !previewTarget.available ? (
                              <span className="task-unavailable" title={previewTarget.reason ?? "Unavailable"}>
                                <TriangleAlert size={12} /> {previewTarget.reason ?? "Unavailable"}
                              </span>
                            ) : null}
                            {state.action !== "down" && state.targetMode === "selected" && included ? (
                              <StackServicePicker
                                stackId={stack.id}
                                override={state.overrides[stack.id]}
                                onChange={(override) => setServiceOverride(stack.id, override)}
                                summary={servicesSummary(state.overrides[stack.id])}
                              />
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="task-section">
            <div className="task-section-head">
              <div>
                <h4>Schedule</h4>
                <p>Times use the task timezone, not the browser clock.</p>
              </div>
            </div>

            <div
              className="task-preset-row"
              role="radiogroup"
              aria-label="Schedule preset"
              onKeyDown={(event) => handleRadioGroupKeyDown(
                event,
                SCHEDULE_PRESETS.map((preset) => preset.id),
                [],
                setPreset,
              )}
            >
              {SCHEDULE_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  role="radio"
                  aria-checked={state.schedule.preset === preset.id}
                  tabIndex={state.schedule.preset === preset.id ? 0 : -1}
                  className="task-preset"
                  data-active={state.schedule.preset === preset.id}
                  data-radio-value={preset.id}
                  onClick={() => setPreset(preset.id)}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            {state.schedule.preset === "once" ? (
              <div className="field">
                <label className="label" htmlFor="task-once-at">Run once at</label>
                <Input
                  ref={onceRef}
                  id="task-once-at"
                  type="datetime-local"
                  value={state.schedule.onceAt}
                  onChange={(event) => updateSchedule({ onceAt: event.target.value })}
                  aria-invalid={scheduleControlInvalid ? "true" : "false"}
                  aria-describedby={scheduleControlInvalid ? "task-schedule-error task-once-help" : "task-once-help"}
                  data-task-invalid={scheduleControlInvalid ? "true" : undefined}
                />
                <span className="help" id="task-once-help">
                  This time is in {timezoneInvalid ? "the task timezone" : onceZone}, the task timezone. The browser clock is not used.
                </span>
                <span className="task-once-resolved" role="status">
                  <CalendarClock size={11} />
                  {onceInstant
                    ? `Resolves to ${formatTaskDate(onceInstant, onceZone, true)}.`
                    : "Choose a valid date and time to see the resolved instant."}
                </span>
                {completedOnce ? (
                  <span className="task-once-finished">This task is finished. Choose a future time to run it again.</span>
                ) : null}
              </div>
            ) : null}

            {state.schedule.preset === "every" ? (
              <div className="task-fields">
                <label className="field">
                  <span className="label">Repeat every</span>
                  <Input
                    type="number"
                    min={1}
                    step={1}
                    value={state.schedule.intervalValue}
                    onChange={(event) => updateSchedule({ intervalValue: Number(event.target.value) })}
                    aria-invalid={scheduleControlInvalid ? "true" : "false"}
                    aria-describedby={scheduleControlInvalid ? "task-schedule-error" : undefined}
                    data-task-invalid={scheduleControlInvalid ? "true" : undefined}
                  />
                </label>
                <label className="field">
                  <span className="label">Unit</span>
                  <select
                    className="select"
                    value={state.schedule.intervalUnit}
                    onChange={(event) => updateSchedule({
                      intervalUnit: event.target.value as ScheduleDraft["intervalUnit"],
                    })}
                  >
                    <option value="minutes">Minutes</option>
                    <option value="hours">Hours</option>
                    <option value="days">Days</option>
                  </select>
                </label>
              </div>
            ) : null}

            {state.schedule.preset === "daily" ? (
              <label className="field" style={{ maxWidth: 220 }}>
                <span className="label">Run daily at</span>
                <Input
                  type="time"
                  value={state.schedule.time}
                  onChange={(event) => updateSchedule({ time: event.target.value })}
                  aria-invalid={scheduleControlInvalid ? "true" : "false"}
                  aria-describedby={scheduleControlInvalid ? "task-schedule-error" : undefined}
                  data-task-invalid={scheduleControlInvalid ? "true" : undefined}
                />
              </label>
            ) : null}

            {state.schedule.preset === "weekly" ? (
              <div className="task-weekly">
                <div className="task-weekdays" role="group" aria-label="Weekdays">
                  {WEEKDAYS.map((day) => (
                    <button
                      key={day.value}
                      type="button"
                      className="task-weekday"
                      data-active={state.schedule.weekdays.includes(day.value)}
                      aria-pressed={state.schedule.weekdays.includes(day.value)}
                      onClick={() => toggleWeekday(day.value)}
                    >
                      {day.label}
                    </button>
                  ))}
                </div>
                <label className="field" style={{ maxWidth: 220 }}>
                  <span className="label">Run at</span>
                  <Input
                    type="time"
                    value={state.schedule.time}
                    onChange={(event) => updateSchedule({ time: event.target.value })}
                    aria-invalid={scheduleControlInvalid ? "true" : "false"}
                    aria-describedby={scheduleControlInvalid ? "task-schedule-error" : undefined}
                    data-task-invalid={scheduleControlInvalid ? "true" : undefined}
                  />
                </label>
              </div>
            ) : null}

            {state.schedule.preset === "monthly" ? (
              <div className="task-fields">
                <label className="field">
                  <span className="label">Day of month</span>
                  <Input
                    type="number"
                    min={1}
                    max={31}
                    step={1}
                    value={state.schedule.monthDay}
                    onChange={(event) => updateSchedule({ monthDay: Number(event.target.value) })}
                    aria-invalid={scheduleControlInvalid ? "true" : "false"}
                    aria-describedby={scheduleControlInvalid ? "task-schedule-error" : undefined}
                    data-task-invalid={scheduleControlInvalid ? "true" : undefined}
                  />
                </label>
                <label className="field">
                  <span className="label">Run at</span>
                  <Input
                    type="time"
                    value={state.schedule.time}
                    onChange={(event) => updateSchedule({ time: event.target.value })}
                    aria-invalid={scheduleControlInvalid ? "true" : "false"}
                    aria-describedby={scheduleControlInvalid ? "task-schedule-error" : undefined}
                    data-task-invalid={scheduleControlInvalid ? "true" : undefined}
                  />
                </label>
              </div>
            ) : null}

            {state.schedule.preset === "custom" ? (
              <label className="field">
                <span className="label">Cron expression</span>
                <Input
                  className="mono"
                  value={state.schedule.cron}
                  onChange={(event) => updateSchedule({ cron: event.target.value })}
                  placeholder="0 4 * * *"
                  spellCheck={false}
                  aria-invalid={scheduleControlInvalid ? "true" : "false"}
                  aria-describedby={scheduleControlInvalid ? "task-schedule-error" : undefined}
                  data-task-invalid={scheduleControlInvalid ? "true" : undefined}
                />
                <span className="help">Minute hour day month weekday. For example, 0 */6 * * * runs every six hours.</span>
              </label>
            ) : null}

            <div className="task-timezone-row">
              <div className="field">
                <label className="label" htmlFor="task-timezone">Timezone</label>
                <Input
                  id="task-timezone"
                  value={state.timezone}
                  onChange={(event) => {
                    setScheduleTouched(true);
                    patch("timezone", event.target.value);
                  }}
                  onBlur={() => setScheduleTouched(true)}
                  list="cetus-task-timezones"
                  placeholder="Europe/Ljubljana"
                  spellCheck={false}
                  aria-invalid={showTimezoneError ? "true" : "false"}
                  aria-describedby={showTimezoneError ? "task-schedule-error" : "task-timezone-help"}
                  data-task-invalid={showTimezoneError ? "true" : undefined}
                />
                <datalist id="cetus-task-timezones">
                  {TASK_TIMEZONES.map((zone) => <option key={zone} value={zone} />)}
                </datalist>
                <span className="help" id="task-timezone-help">
                  An IANA timezone. Cetus applies daylight saving changes when it evaluates the schedule.
                </span>
              </div>
              <Button type="button" size="sm" variant="ghost" onClick={() => {
                setScheduleTouched(true);
                patch("timezone", browserZone);
              }}>
                <Globe2 size={13} /> Use {browserZone} (browser)
              </Button>
            </div>

            {showScheduleError ? (
              <div className="task-error" id="task-schedule-error">
                <TriangleAlert size={12} /> {scheduleError}
              </div>
            ) : null}
          </section>

          <section className="task-section">
            <div className="task-section-head">
              <div>
                <h4>Options</h4>
                <p>Options apply to this task only. Nothing is inherited from another schedule.</p>
              </div>
            </div>

            {state.action === "update" ? (
              <div className="task-options">
                <OptionRow
                  label="Only when a new image is available"
                  description="Skip the task when the registry digest has not changed."
                  checked={state.updateOptions.onlyWhenUpdateAvailable}
                  onChange={(value) => patch("updateOptions", { ...state.updateOptions, onlyWhenUpdateAvailable: value })}
                />
                <OptionRow
                  label="Health gate"
                  description="Wait for containers to stay running and healthy before reporting success."
                  checked={state.updateOptions.healthCheck}
                  onChange={(value) => patch("updateOptions", { ...state.updateOptions, healthCheck: value })}
                />
                <OptionRow
                  label="Roll back on failure"
                  description="Restore the previous compose file and image IDs when the health gate fails."
                  checked={state.updateOptions.rollback}
                  onChange={(value) => patch("updateOptions", { ...state.updateOptions, rollback: value })}
                />
                <OptionRow
                  label="Respect update labels"
                  description="Skip services labeled io.zbejas.cetus.update=false or com.centurylinklabs.watchtower.enable=false."
                  checked={state.updateOptions.respectUpdateLabels}
                  onChange={(value) => patch("updateOptions", { ...state.updateOptions, respectUpdateLabels: value })}
                />
                <div className="task-fields">
                  <div className="field">
                    <label className="label" htmlFor="task-health-grace">Health grace seconds</label>
                    <Input
                      id="task-health-grace"
                      type="number"
                      min={10}
                      max={600}
                      step={5}
                      value={state.updateOptions.healthGraceSeconds}
                      onChange={(event) => patch("updateOptions", { ...state.updateOptions, healthGraceSeconds: Number(event.target.value) })}
                      onBlur={() => setGraceTouched(true)}
                      aria-invalid={showGraceError ? "true" : "false"}
                      aria-describedby={showGraceError ? "task-health-grace-error" : undefined}
                      data-task-invalid={graceError ? "true" : undefined}
                    />
                    <span className="help">10 to 600 seconds after containers start.</span>
                    {showGraceError ? (
                      <span className="help task-error" id="task-health-grace-error" role={attempted ? undefined : "status"}>
                        <TriangleAlert size={12} /> {graceError}
                      </span>
                    ) : null}
                  </div>
                  {state.targetMode !== "selected" ? (
                    <div className="field">
                      <label className="label" htmlFor="task-excluded-services">Excluded services on fleet-wide targets</label>
                      <Input
                        id="task-excluded-services"
                        value={state.fleetExcludedServices}
                        onChange={(event) => patch("fleetExcludedServices", event.target.value)}
                        placeholder="gluetun, watchtower"
                      />
                      <span className="help">Comma separated service names. Applies to all and host-group targets.</span>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : (
              <div className="task-note">
                <ShieldCheck size={14} />
                <span>This action has no update options. Operations appear in Activity and notification channels receive the matching operation events.</span>
              </div>
            )}

            {state.action === "update" ? (
              <div className="task-note">
                <Layers size={14} />
                <span>Operations appear in Activity. Notification channels receive the matching operation events without a separate task notification setting.</span>
              </div>
            ) : null}

            {state.action === "down" ? (
              <label className="task-ack" htmlFor="task-down-ack">
                <input
                  id="task-down-ack"
                  type="checkbox"
                  checked={state.downAck}
                  onChange={(event) => patch("downAck", event.target.checked)}
                  aria-invalid={showDownError ? "true" : "false"}
                  aria-describedby={showDownError ? "task-down-error" : undefined}
                  data-task-invalid={downError ? "true" : undefined}
                />
                <span>I understand this stops and removes the selected containers and networks.</span>
              </label>
            ) : null}
            {showDownError ? (
              <div className="task-error" id="task-down-error">
                <TriangleAlert size={12} /> {downError}
              </div>
            ) : null}
          </section>
        </div>

        <aside className="task-preview" aria-label="Task preview" aria-busy={previewLoading} tabIndex={0}>
          <div className="task-preview-head">
            <div>
              <strong>Preview</strong>
              <span>{previewLoading ? "Refreshing" : "Live draft"}</span>
            </div>
            <CalendarClock size={15} />
          </div>

          {previewError ? (
            <div className="task-preview-error" role="alert">
              <TriangleAlert size={12} /> {previewError}
            </div>
          ) : !preview ? (
            <div className="task-preview-empty">{previewLoading ? "Calculating targets." : "No targets resolved yet."}</div>
          ) : (
            <>
              <div className="task-preview-count">
                <strong>{preview.targets.length}</strong>
                <span>{preview.targets.length === 1 ? "target" : "targets"}</span>
              </div>

              <div className="task-preview-list" role="list">
                {visibleTargets.map((target) => (
                  <div className="task-preview-target" key={target.stackId} role="listitem">
                    <span className={cn("task-preview-dot", target.available ? "is-on" : "is-off")} />
                    <div>
                      <strong>{target.displayName}</strong>
                      <span>
                        {target.hostName} · {target.services.length
                          ? `${target.services.length} services`
                          : target.excludedServices.length
                            ? `all except ${target.excludedServices.join(", ")}`
                            : "all services"}
                      </span>
                      {!target.available ? <em>{target.reason ?? "Offline at run time"}</em> : null}
                    </div>
                  </div>
                ))}
                {preview.targets.length === 0 ? (
                  <div className="task-preview-empty" role="listitem">No stacks resolve for this target set.</div>
                ) : null}
              </div>

              {preview.targets.length > 8 ? (
                <button
                  type="button"
                  className="task-preview-more"
                  aria-expanded={showAllTargets}
                  onClick={() => setShowAllTargets((current) => !current)}
                >
                  {showAllTargets ? "Show less" : `+${preview.targets.length - 8} more`}
                </button>
              ) : null}

              {unavailableWarning ? (
                <div className="task-preview-offline" role="status">
                  <TriangleAlert size={13} />
                  <span>{unavailableWarning}</span>
                </div>
              ) : null}

              {warnings.length > 0 ? (
                <div className="task-preview-warnings">
                  {warnings.map((warning) => (
                    <div key={warning}><TriangleAlert size={12} /> {warning}</div>
                  ))}
                </div>
              ) : null}

              <div className="task-preview-next">
                <div className="task-next-runs-label">Next runs</div>
                {scheduleError ? (
                  <span className="help">Next runs appear when the schedule is valid.</span>
                ) : nextRuns.length > 0 ? (
                  nextRuns.slice(0, 3).map((run) => (
                    <span key={run}><CalendarClock size={11} /> {formatTaskDate(run, schedule?.timezone ?? state.timezone.trim(), true)}</span>
                  ))
                ) : (
                  <span className="help">{state.enabled ? "Not scheduled." : "Task is disabled."}</span>
                )}
              </div>
            </>
          )}

          <div className="task-preview-summary">
            <div><span>Action</span><strong>{TASK_ACTION_LABELS[state.action]}</strong></div>
            <div><span>Targets</span><strong>{previewTargetSummary}</strong></div>
            <div><span>Schedule</span><strong>{schedule ? scheduleText(schedule) : "Invalid"}</strong></div>
          </div>
        </aside>
      </div>

      <div className="task-editor-footer">
        <div className="task-editor-status">
          {discard ? (
            <span className="task-editor-discard-message" id="task-discard-message" role="status">
              Discard changes?
            </span>
          ) : null}
          {saveError ? (
            <div className="task-save-error" role="alert">
              <TriangleAlert size={13} /> <span>{saveError}</span>
            </div>
          ) : null}
          {!discard && attempted && validationError ? (
            <div className="task-save-hint" role="alert" ref={summaryRef} tabIndex={-1}>
              <TriangleAlert size={12} /> <span>{validationError}</span>
            </div>
          ) : null}
        </div>
        <div className="task-editor-actions">
          {discard ? (
            <>
              <Button
                ref={keepEditingRef}
                type="button"
                variant="ghost"
                onClick={() => onDiscardChange(false)}
                aria-describedby="task-discard-message"
              >
                Keep editing
              </Button>
              <Button type="button" variant="danger" onClick={onClose}>
                Discard
              </Button>
            </>
          ) : (
            <>
              <Button ref={cancelRef} type="button" variant="ghost" onClick={onRequestClose} disabled={busy}>Cancel</Button>
              <Button type="submit" variant="primary" loading={busy}>
                {editing ? "Save task" : duplicate ? "Create copy" : "Create task"}
              </Button>
            </>
          )}
        </div>
      </div>
    </form>
  );
}

function OptionRow({
  label,
  description,
  checked,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <div className="task-option-row">
      <div>
        <strong>{label}</strong>
        <span>{description}</span>
      </div>
      <Switch checked={checked} onChange={onChange} label={label} />
    </div>
  );
}

function StackServicePicker({
  stackId,
  override,
  summary,
  onChange,
}: {
  stackId: string;
  override?: ServiceOverride;
  summary: string;
  onChange: (override: ServiceOverride) => void;
}) {
  const [open, setOpen] = useState(false);
  const stackQuery = useQuery({
    queryKey: queryKeys.stack(stackId),
    queryFn: () => api.stack(stackId),
    enabled: open,
    staleTime: 30_000,
  });
  const serviceNames = (stackQuery.data?.services ?? []).map((service) => service.name);
  const included = includedServiceNames(override, serviceNames);

  function toggle(name: string) {
    if (serviceNames.length === 0) return;
    const next = new Set(included);
    if (next.has(name)) {
      if (next.size === 1) return;
      next.delete(name);
    } else {
      next.add(name);
    }
    const excluded = serviceNames.filter((service) => !next.has(service));
    onChange({ services: undefined, excludeServices: excluded.length ? excluded : undefined });
  }
  return (
    <div className="task-service-expander" data-open={open}>
      <button
        type="button"
        className="task-service-toggle"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        Services
        <span>{summary}</span>
      </button>
      {open ? (
        <div className="task-services">
          {stackQuery.isLoading ? (
            <span className="help">Loading services.</span>
          ) : stackQuery.isError ? (
            <span className="help task-error">
              {stackQuery.error instanceof Error ? stackQuery.error.message : "Services could not be loaded."}
            </span>
          ) : serviceNames.length === 0 ? (
            <span className="help">No services reported.</span>
          ) : (
            <>
              {serviceNames.length > 1 ? (
                <span className="help task-service-hint" id={`task-services-hint-${stackId}`}>
                  Keep at least one service selected.
                </span>
              ) : null}
              {serviceNames.map((name) => {
                const locked = included.has(name) && included.size === 1;
                return (
                  <label
                    key={name}
                    className="task-check task-service-check"
                    data-locked={locked}
                    title={locked ? "Keep at least one service selected." : undefined}
                  >
                    <input
                      type="checkbox"
                      checked={included.has(name)}
                      disabled={locked}
                      onChange={() => toggle(name)}
                      aria-describedby={serviceNames.length > 1 ? `task-services-hint-${stackId}` : undefined}
                    />
                    <span className="mono">{name}</span>
                  </label>
                );
              })}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
