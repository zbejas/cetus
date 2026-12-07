interface CronField {
  values: Set<number>;
  wildcard: boolean;
}

export interface ParsedCron {
  minute: CronField;
  hour: CronField;
  dayOfMonth: CronField;
  month: CronField;
  dayOfWeek: CronField;
}

function parseField(input: string, min: number, max: number, normalize?: (value: number) => number): CronField | null {
  const pieces = input.split(",").map((value) => value.trim()).filter(Boolean);
  if (!pieces.length) return null;
  const values = new Set<number>();
  let wildcard = false;

  for (const piece of pieces) {
    const [base, stepRaw] = piece.split("/");
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1 || step > max) return null;
    let start: number;
    let end: number;
    if (base === "*" || base === "?") {
      start = min;
      end = max;
      wildcard = true;
    } else if (base.includes("-")) {
      const [startRaw, endRaw] = base.split("-");
      start = Number(startRaw);
      end = Number(endRaw);
    } else {
      start = Number(base);
      end = stepRaw === undefined ? start : max;
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || end < start) return null;
    for (let value = start; value <= end; value += step) {
      values.add(normalize ? normalize(value) : value);
    }
  }

  return { values, wildcard };
}

export function parseCron(expression: string): ParsedCron | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const minute = parseField(fields[0], 0, 59);
  const hour = parseField(fields[1], 0, 23);
  const dayOfMonth = parseField(fields[2], 1, 31);
  const month = parseField(fields[3], 1, 12);
  const dayOfWeek = parseField(fields[4], 0, 7, (value) => value === 7 ? 0 : value);
  if (!minute || !hour || !dayOfMonth || !month || !dayOfWeek) return null;
  return { minute, hour, dayOfMonth, month, dayOfWeek };
}

export function isValidCron(expression: string) {
  return parseCron(expression) !== null;
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function zonedParts(date: Date, timeZone: string) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
    }).formatToParts(date);
    const map = new Map(parts.map((part) => [part.type, part.value]));
    return {
      year: Number(map.get("year")),
      minute: Number(map.get("minute")),
      hour: Number(map.get("hour")) % 24,
      day: Number(map.get("day")),
      month: Number(map.get("month")),
      weekday: WEEKDAYS[map.get("weekday") ?? "Sun"] ?? 0,
    };
  } catch {
    return null;
  }
}

export function cronMatches(expression: string, date: Date, timeZone: string) {
  const cron = parseCron(expression);
  if (!cron) return false;
  const parts = zonedParts(date, timeZone);
  if (!parts) return false;
  if (!cron.minute.values.has(parts.minute)) return false;
  if (!cron.hour.values.has(parts.hour)) return false;
  if (!cron.month.values.has(parts.month)) return false;
  const dayMatches = cron.dayOfMonth.values.has(parts.day);
  const weekdayMatches = cron.dayOfWeek.values.has(parts.weekday);
  if (cron.dayOfMonth.wildcard && cron.dayOfWeek.wildcard) return true;
  if (cron.dayOfMonth.wildcard) return weekdayMatches;
  if (cron.dayOfWeek.wildcard) return dayMatches;
  return dayMatches || weekdayMatches;
}

export function nextCronDate(expression: string, timeZone: string, from = new Date(), horizonDays = 366 * 8) {
  const cron = parseCron(expression);
  if (!cron) return null;
  const start = new Date(from.getTime());
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);
  const startParts = zonedParts(start, timeZone);
  if (!startParts) return null;
  const startDay = Date.UTC(startParts.year, startParts.month - 1, startParts.day);
  const hours = Array.from(cron.hour.values).sort((a, b) => a - b);
  const minutes = Array.from(cron.minute.values).sort((a, b) => a - b);

  for (let dayOffset = 0; dayOffset <= horizonDays; dayOffset += 1) {
    const day = new Date(startDay + dayOffset * 86_400_000);
    const year = day.getUTCFullYear();
    const month = day.getUTCMonth() + 1;
    const dayOfMonth = day.getUTCDate();
    if (!cron.month.values.has(month)) continue;

    const weekday = day.getUTCDay();
    const dayMatches = cron.dayOfMonth.values.has(dayOfMonth);
    const weekdayMatches = cron.dayOfWeek.values.has(weekday);
    const dateMatches = cron.dayOfMonth.wildcard && cron.dayOfWeek.wildcard
      ? true
      : cron.dayOfMonth.wildcard
        ? weekdayMatches
        : cron.dayOfWeek.wildcard
          ? dayMatches
          : dayMatches || weekdayMatches;
    if (!dateMatches) continue;

    for (const hour of hours) {
      for (const minute of minutes) {
        for (const candidate of wallTimeCandidates(year, month, dayOfMonth, hour, minute, timeZone)) {
          if (candidate.getTime() >= start.getTime()) return candidate.toISOString();
        }
      }
    }
  }
  return null;
}

function zoneOffsetMs(date: Date, timeZone: string) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).formatToParts(date);
    const map = new Map(parts.map((part) => [part.type, part.value]));
    const asUTC = Date.UTC(
      Number(map.get("year")),
      Number(map.get("month")) - 1,
      Number(map.get("day")),
      Number(map.get("hour")) % 24,
      Number(map.get("minute")),
      Number(map.get("second")),
    );
    return asUTC - date.getTime();
  } catch {
    return Number.NaN;
  }
}

function wallTimeCandidates(year: number, month: number, day: number, hour: number, minute: number, timeZone: string) {
  const naive = Date.UTC(year, month - 1, day, hour, minute);
  const offsets = new Set<number>();
  let guess = naive;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const offset = zoneOffsetMs(new Date(guess), timeZone);
    if (Number.isNaN(offset)) return [];
    offsets.add(offset);
    guess = naive - offset;
  }
  const finalOffset = zoneOffsetMs(new Date(guess), timeZone);
  if (!Number.isNaN(finalOffset)) offsets.add(finalOffset);

  const candidates: Date[] = [];
  for (const offset of offsets) {
    const candidate = new Date(naive - offset);
    const parts = zonedParts(candidate, timeZone);
    if (
      parts
      && parts.year === year
      && parts.month === month
      && parts.day === day
      && parts.hour === hour
      && parts.minute === minute
    ) {
      candidates.push(candidate);
    }
  }
  return candidates.sort((a, b) => a.getTime() - b.getTime());
}

export function cronToDailyTime(expression: string) {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const minute = Number(fields[0]);
  const hour = Number(fields[1]);
  if (!Number.isInteger(minute) || !Number.isInteger(hour) || minute < 0 || minute > 59 || hour < 0 || hour > 23) return null;
  if (!fields[2].includes("*") || !fields[3].includes("*") || !fields[4].includes("*")) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

export function dailyTimeToCron(time: string) {
  const match = time.match(/^(\d{2}):(\d{2})$/);
  if (!match) return "0 4 * * *";
  return `${Number(match[2])} ${Number(match[1])} * * *`;
}
