import type { TaskRunStatus, TaskSchedule } from "@shared/tasks";
import { formatDate, titleCase } from "./format";

export type SchedulePreset = "once" | "every" | "daily" | "weekly" | "monthly" | "custom";
export type IntervalUnit = "minutes" | "hours" | "days";

const MAX_INTERVAL_MINUTES = 43_200;

export interface ScheduleDraft {
  preset: SchedulePreset;
  onceAt: string;
  onceAtInstant?: string;
  intervalValue: number;
  intervalUnit: IntervalUnit;
  time: string;
  weekdays: number[];
  monthDay: number;
  cron: string;
}

export const SCHEDULE_PRESETS: Array<{ id: SchedulePreset; label: string }> = [
  { id: "once", label: "Once" },
  { id: "every", label: "Every" },
  { id: "daily", label: "Daily" },
  { id: "weekly", label: "Weekly" },
  { id: "monthly", label: "Monthly" },
  { id: "custom", label: "Custom cron" },
];

export const WEEKDAYS = [
  { value: 0, label: "Sun" },
  { value: 1, label: "Mon" },
  { value: 2, label: "Tue" },
  { value: 3, label: "Wed" },
  { value: 4, label: "Thu" },
  { value: 5, label: "Fri" },
  { value: 6, label: "Sat" },
] as const;

export const TASK_TIMEZONES = [
  "UTC",
  "Europe/Ljubljana",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "Europe/Madrid",
  "Europe/Warsaw",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Sao_Paulo",
  "Asia/Tokyo",
  "Asia/Singapore",
  "Asia/Kolkata",
  "Australia/Sydney",
  "Pacific/Auckland",
];

export function browserTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function emptyScheduleDraft(): ScheduleDraft {
  return {
    preset: "daily",
    onceAt: "",
    intervalValue: 6,
    intervalUnit: "hours",
    time: "04:00",
    weekdays: [1],
    monthDay: 1,
    cron: "0 4 * * *",
  };
}

export function scheduleDraftFrom(schedule: TaskSchedule | null | undefined): ScheduleDraft {
  const draft = emptyScheduleDraft();
  if (!schedule) return draft;

  if (schedule.kind === "once") {
    draft.preset = "once";
    draft.onceAt = instantToWallTime(schedule.onceAt, schedule.timezone);
    draft.onceAtInstant = schedule.onceAt ?? undefined;
    return draft;
  }

  if (schedule.kind === "interval") {
    draft.preset = "every";
    const minutes = Math.max(1, Math.round(schedule.intervalMinutes ?? 60));
    if (minutes % 1440 === 0) {
      draft.intervalUnit = "days";
      draft.intervalValue = minutes / 1440;
    } else if (minutes % 60 === 0) {
      draft.intervalUnit = "hours";
      draft.intervalValue = minutes / 60;
    } else {
      draft.intervalUnit = "minutes";
      draft.intervalValue = minutes;
    }
    return draft;
  }

  const cron = schedule.cron?.trim() ?? "";
  draft.cron = cron || draft.cron;
  const fields = cron.split(/\s+/);
  if (fields.length !== 5) {
    draft.preset = "custom";
    return draft;
  }

  const time = clockFromFields(fields[0], fields[1]);
  const weeklyDays = fields[4] === "*" ? null : weekdaysFromField(fields[4]);
  if (time && fields[2] === "*" && fields[3] === "*" && fields[4] === "*") {
    draft.preset = "daily";
    draft.time = time;
    return draft;
  }
  if (time && fields[2] === "*" && fields[3] === "*" && weeklyDays && weeklyDays.length > 0) {
    draft.preset = "weekly";
    draft.time = time;
    draft.weekdays = weeklyDays;
    return draft;
  }
  if (time && fields[3] === "*" && fields[4] === "*") {
    const day = plainNumber(fields[2]);
    if (day && day >= 1 && day <= 31) {
      draft.preset = "monthly";
      draft.time = time;
      draft.monthDay = day;
      return draft;
    }
  }

  draft.preset = "custom";
  return draft;
}

export function scheduleDraftError(draft: ScheduleDraft, timezone: string, allowPastOnce = false): string | null {
  if (!timezone.trim()) return "Choose a timezone.";
  if (!isValidTimezone(timezone.trim())) return "Enter a valid IANA timezone, such as Europe/Ljubljana.";
  if (draft.preset === "once") {
    if (!draft.onceAt) return "Choose a date and time.";
    const instant = wallTimeToInstant(draft.onceAt, timezone.trim());
    if (!instant) return "Choose a valid date and time in the task timezone.";
    if (new Date(instant).getTime() <= Date.now() && !allowPastOnce) return "The once time must be in the future.";
    return null;
  }
  if (draft.preset === "every") {
    if (!Number.isFinite(draft.intervalValue) || draft.intervalValue < 1) return "Enter an interval of at least 1.";
    if (!Number.isInteger(draft.intervalValue)) return "The interval must be a whole number.";
    const minutes = draft.intervalValue * (draft.intervalUnit === "days" ? 1440 : draft.intervalUnit === "hours" ? 60 : 1);
    if (minutes > MAX_INTERVAL_MINUTES) return "The interval must be 30 days or less.";
    return null;
  }
  if (draft.preset === "daily" || draft.preset === "weekly" || draft.preset === "monthly") {
    if (!timeParts(draft.time)) return "Enter a valid time.";
  }
  if (draft.preset === "weekly" && draft.weekdays.length === 0) {
    return "Choose at least one weekday.";
  }
  if (draft.preset === "monthly") {
    if (!Number.isInteger(draft.monthDay) || draft.monthDay < 1 || draft.monthDay > 31) {
      return "Choose a day between 1 and 31.";
    }
  }
  if (draft.preset === "custom") {
    return cronError(draft.cron);
  }
  return null;
}

export function scheduleFromDraft(draft: ScheduleDraft, timezone: string, allowPastOnce = false): TaskSchedule | null {
  if (scheduleDraftError(draft, timezone, allowPastOnce)) return null;
  const zone = timezone.trim();
  const base = {
    timezone: zone,
    onceAt: null as string | null,
    intervalMinutes: null as number | null,
    cron: null as string | null,
  };

  if (draft.preset === "once") {
    const preserved = draft.onceAtInstant
      && instantToWallTime(draft.onceAtInstant, zone) === draft.onceAt
      ? draft.onceAtInstant
      : null;
    const onceAt = preserved ?? wallTimeToInstant(draft.onceAt, zone);
    if (!onceAt) return null;
    return { ...base, kind: "once", onceAt };
  }

  if (draft.preset === "every") {
    const multiplier = draft.intervalUnit === "days" ? 1440 : draft.intervalUnit === "hours" ? 60 : 1;
    return { ...base, kind: "interval", intervalMinutes: Math.round(draft.intervalValue * multiplier) };
  }

  const parts = timeParts(draft.time);
  if (!parts) return null;
  const minute = parts[0];
  const hour = parts[1];

  if (draft.preset === "daily") {
    return { ...base, kind: "cron", cron: `${minute} ${hour} * * *` };
  }

  if (draft.preset === "weekly") {
    const days = Array.from(new Set(draft.weekdays)).sort((a, b) => a - b);
    const dayField = days.length === 7 ? "*" : days.join(",");
    return { ...base, kind: "cron", cron: `${minute} ${hour} * * ${dayField}` };
  }

  if (draft.preset === "monthly") {
    return { ...base, kind: "cron", cron: `${minute} ${hour} ${draft.monthDay} * *` };
  }

  return { ...base, kind: "cron", cron: draft.cron.trim().replace(/\s+/g, " ") };
}

export function scheduleText(schedule: TaskSchedule | null | undefined): string {
  if (!schedule) return "No schedule";
  const zone = schedule.timezone || "UTC";

  if (schedule.kind === "once") {
    return `Once ${formatTaskDate(schedule.onceAt, zone)} · ${zone}`;
  }

  if (schedule.kind === "interval") {
    const minutes = Math.max(1, Math.round(schedule.intervalMinutes ?? 60));
    if (minutes % 1440 === 0) {
      const days = minutes / 1440;
      return `Every ${days} day${days === 1 ? "" : "s"}`;
    }
    if (minutes % 60 === 0) {
      const hours = minutes / 60;
      return `Every ${hours} hour${hours === 1 ? "" : "s"}`;
    }
    return `Every ${minutes} minute${minutes === 1 ? "" : "s"}`;
  }

  const fields = (schedule.cron ?? "").trim().split(/\s+/);
  if (fields.length !== 5) {
    return `Cron ${schedule.cron || "not set"} · ${zone}`;
  }
  const time = clockFromFields(fields[0], fields[1]);
  if (time && fields[2] === "*" && fields[3] === "*" && fields[4] === "*") {
    return `Daily ${time} · ${zone}`;
  }
  if (time && fields[2] === "*" && fields[3] === "*") {
    const days = fields[4] === "*" ? [0, 1, 2, 3, 4, 5, 6] : weekdaysFromField(fields[4]);
    if (days && days.length > 0) {
      return `Weekly ${weekdayText(days)} ${time} · ${zone}`;
    }
  }
  if (time && fields[3] === "*" && fields[4] === "*") {
    const day = plainNumber(fields[2]);
    if (day) return `Monthly day ${day} at ${time} · ${zone}`;
  }
  return `Cron ${schedule.cron} · ${zone}`;
}

export function formatTaskDate(value: string | null | undefined, timezone?: string | null, withZone = false) {
  if (!value) return "n/a";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "n/a";
  const zone = timezone?.trim();
  try {
    const text = new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      ...(zone ? { timeZone: zone } : {}),
    }).format(date);
    return withZone && zone ? `${text} · ${zone}` : text;
  } catch {
    return formatDate(value);
  }
}

export function finishedTaskText(task: { completedAt: string | null; lastStatus: TaskRunStatus | null }) {
  if (!task.completedAt) return "";
  if (!task.lastStatus || task.lastStatus === "success") return "Finished";
  return `Finished · ${titleCase(task.lastStatus)}`;
}

export function formatWeekday(value: number) {
  return WEEKDAYS.find((day) => day.value === value)?.label ?? String(value);
}

export function weekdayText(days: number[]) {
  const sorted = Array.from(new Set(days)).sort((a, b) => a - b);
  if (sorted.length === 7) return "every day";
  if (sorted.length === 5 && sorted.every((day, index) => day === index + 1)) return "Mon-Fri";
  if (sorted.length === 2 && sorted[0] === 0 && sorted[1] === 6) return "weekends";
  return sorted.map(formatWeekday).join(", ");
}

export function cronError(cron: string): string | null {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return "Cron must have five fields: minute hour day month weekday.";
  const ranges: Array<[number, number]> = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (!/^[0-9*,/\-]+$/.test(field)) {
      return "Cron fields can use numbers, lists, ranges, and steps only.";
    }
    const plain = plainNumber(field);
    if (plain !== null) {
      const [min, max] = ranges[index];
      if (plain < min || plain > max) {
        return `Cron field ${index + 1} must be between ${min} and ${max}.`;
      }
    }
  }
  return null;
}

export function wallTimeToInstant(local: string, timeZone: string): string | null {
  const wall = wallTimeParts(local);
  if (!wall) return null;
  const zone = timeZone.trim();
  if (!zone || !isValidTimezone(zone)) return null;
  const naive = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  let instant = naive - zoneOffsetMs(naive, zone);
  instant = naive - zoneOffsetMs(instant, zone);
  instant = naive - zoneOffsetMs(instant, zone);
  const resolved = new Date(instant).toISOString();
  const roundTrip = instantToWallTime(resolved, zone);
  if (roundTrip !== local.trim().slice(0, 16)) return null;
  return resolved;
}

export function instantToWallTime(value: string | null | undefined, timeZone: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const zone = timeZone.trim();
  if (!zone || !isValidTimezone(zone)) return "";
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(date);
    const values: Record<string, string> = {};
    for (const part of parts) {
      if (part.type !== "literal") values[part.type] = part.value;
    }
    return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}`;
  } catch {
    return "";
  }
}

function wallTimeParts(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value.trim());
  if (!match) return null;
  const parts = match.slice(1).map(Number);
  const [year, month, day, hour, minute] = parts;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59) return null;
  return { year, month, day, hour, minute };
}

function zoneOffsetMs(instant: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(instant));
  const values: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== "literal") values[part.type] = Number(part.value);
  }
  const hour = values.hour === 24 ? 0 : values.hour;
  const asUTC = Date.UTC(values.year, values.month - 1, values.day, hour, values.minute, values.second);
  return asUTC - instant;
}

function timeParts(value: string): [number, number] | null {
  const match = /^(\d{1,2}):(\d{1,2})$/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  return [minute, hour];
}

function clockFromFields(minuteField: string, hourField: string) {
  const minute = plainNumber(minuteField);
  const hour = plainNumber(hourField);
  if (minute === null || hour === null) return null;
  if (minute < 0 || minute > 59 || hour < 0 || hour > 23) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function plainNumber(value: string) {
  if (!/^\d+$/.test(value)) return null;
  return Number(value);
}

function weekdaysFromField(value: string): number[] | null {
  const days = new Set<number>();
  for (const part of value.split(",")) {
    if (/^\d+$/.test(part)) {
      const day = Number(part) === 7 ? 0 : Number(part);
      if (day < 0 || day > 6) return null;
      days.add(day);
      continue;
    }
    const range = /^(\d+)-(\d+)$/.exec(part);
    if (!range) return null;
    const start = Number(range[1]) === 7 ? 0 : Number(range[1]);
    const end = Number(range[2]) === 7 ? 0 : Number(range[2]);
    if (start < 0 || end > 6) return null;
    if (start <= end) {
      for (let day = start; day <= end; day += 1) days.add(day);
    } else {
      for (let day = start; day <= 6; day += 1) days.add(day);
      for (let day = 0; day <= end; day += 1) days.add(day);
    }
  }
  return Array.from(days).sort((a, b) => a - b);
}

export function isValidTimezone(value: string) {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
