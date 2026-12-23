/**
 * Five-field cron expressions (minute hour day-of-month month day-of-week) evaluated in an IANA time zone.
 *
 * Supported per field: `*`, numbers, ranges (`1-5`), lists (`1,15`), steps (`*\/15`, `9-17/2`), and the names
 * `jan`..`dec` and `sun`..`sat`. Day-of-week accepts 0-7 (0 and 7 are Sunday). As in classic cron, when both
 * day-of-month and day-of-week are restricted, a day matches if either one does.
 */

export interface CronSpec {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  daysRestricted: boolean;
  weekdaysRestricted: boolean;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function parseField(raw: string, label: string, min: number, max: number, names?: string[], nameBase = 0): Set<number> {
  const out = new Set<number>();
  const value = (s: string): number => {
    const lower = s.toLowerCase();
    const named = names ? names.indexOf(lower) : -1;
    if (named >= 0) return named + nameBase;
    if (!/^\d+$/.test(s)) throw new Error(`${label}: "${s}" is not a number${names ? ' or name' : ''}`);
    const n = Number(s);
    if (n < min || n > max) throw new Error(`${label}: ${n} is outside ${min}-${max}`);
    return n;
  };
  for (const part of raw.split(',')) {
    if (!part) throw new Error(`${label}: empty list item`);
    const [range, stepRaw, extra] = part.split('/');
    if (extra !== undefined) throw new Error(`${label}: "${part}" has more than one "/"`);
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw) || Number(stepRaw) < 1) throw new Error(`${label}: step "${stepRaw}" must be a positive number`);
      step = Number(stepRaw);
    }
    let lo: number;
    let hi: number;
    if (range === '*') {
      lo = min; hi = max;
    } else if (range.includes('-')) {
      const [a, b, more] = range.split('-');
      if (more !== undefined || !a || !b) throw new Error(`${label}: bad range "${range}"`);
      lo = value(a); hi = value(b);
      if (lo > hi) throw new Error(`${label}: range "${range}" runs backwards`);
    } else {
      lo = value(range);
      hi = stepRaw !== undefined ? max : lo;
    }
    for (let n = lo; n <= hi; n += step) out.add(n);
  }
  return out;
}

export function parseCron(expr: string): CronSpec {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error('a cron expression has 5 fields: minute hour day-of-month month day-of-week');
  const [mi, h, dom, mon, dow] = fields;
  const weekdays = parseField(dow, 'day of week', 0, 7, WEEKDAYS);
  if (weekdays.has(7)) { weekdays.delete(7); weekdays.add(0); }
  return {
    minutes: parseField(mi, 'minute', 0, 59),
    hours: parseField(h, 'hour', 0, 23),
    days: parseField(dom, 'day of month', 1, 31),
    months: parseField(mon, 'month', 1, 12, MONTHS, 1),
    weekdays,
    daysRestricted: dom !== '*',
    weekdaysRestricted: dow !== '*',
  };
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function localParts(t: Date, tz: string) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', weekday: 'short',
    });
    formatters.set(tz, f);
  }
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(t)) p[part.type] = part.value;
  return {
    month: Number(p.month), day: Number(p.day), hour: Number(p.hour), minute: Number(p.minute),
    weekday: WEEKDAYS.indexOf(p.weekday.toLowerCase().slice(0, 3)),
  };
}

const MINUTE = 60_000;

/**
 * The first instant strictly after `after` whose wall-clock time in `tz` matches the expression. Wall-clock times
 * skipped by a daylight-saving jump do not fire; times repeated by a fall-back jump fire once per occurrence.
 * Throws if nothing matches within about four years (for example `0 0 30 2 *`).
 */
export function nextCronTime(spec: CronSpec, tz: string, after: Date): Date {
  if (spec.daysRestricted && !spec.weekdaysRestricted) {
    const longest = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    const possible = [...spec.months].some((m) => [...spec.days].some((d) => d <= longest[m - 1]));
    if (!possible) throw new Error('this cron expression never matches');
  }
  let t = Math.floor(after.getTime() / MINUTE) * MINUTE + MINUTE;
  const limit = t + 4 * 366 * 24 * 60 * MINUTE;
  while (t < limit) {
    const p = localParts(new Date(t), tz);
    const dayOk = spec.daysRestricted && spec.weekdaysRestricted
      ? spec.days.has(p.day) || spec.weekdays.has(p.weekday)
      : spec.days.has(p.day) && spec.weekdays.has(p.weekday);
    if (!spec.months.has(p.month) || !dayOk) {
      // Jump close to the next local midnight; stop an hour short so a daylight-saving change cannot skip past it.
      const toMidnight = (24 * 60 - (p.hour * 60 + p.minute));
      t += Math.max(1, toMidnight - 60) * MINUTE;
      continue;
    }
    if (!spec.hours.has(p.hour)) {
      // Half-hour jumps keep zones with 30-minute offsets or shifts exact.
      t += (30 - (p.minute % 30)) * MINUTE;
      continue;
    }
    if (!spec.minutes.has(p.minute)) {
      t += MINUTE;
      continue;
    }
    return new Date(t);
  }
  throw new Error('this cron expression never matches');
}

/** Parses and checks an expression and zone together; returns the next fire time or throws a readable error. */
export function validateCron(expr: string, tz: string, now = new Date(), minGapMinutes = 5): Date {
  if (!isValidTimeZone(tz)) throw new Error(`unknown time zone "${tz}"`);
  const spec = parseCron(expr);
  const mins = [...spec.minutes].sort((a, b) => a - b);
  if (mins.length > 1) {
    const gaps = mins.map((m, i) => (i + 1 < mins.length ? mins[i + 1] - m : mins[0] + 60 - m));
    // A gap across the hour only counts if the next hour also fires.
    const crossHour = gaps[gaps.length - 1];
    const tooClose = gaps.slice(0, -1).some((g) => g < minGapMinutes) || (crossHour < minGapMinutes && spec.hours.size > 1);
    if (tooClose) throw new Error(`schedules may not run more often than every ${minGapMinutes} minutes`);
  }
  return nextCronTime(spec, tz, now);
}
