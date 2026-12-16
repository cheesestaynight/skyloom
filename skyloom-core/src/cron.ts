/**
 * Minimal 5-field cron parser/matcher (step 7, report §B11): `minute hour
 * day-of-month month day-of-week`. Times are UTC — the server/VPS clock is
 * the reference, and UTC keeps the matcher deterministic in tests (a
 * single-owner install documents its schedules in UTC; the UI says so).
 *
 * Supported per field: `*`, `*\/n`, `a,b`, `a-b`, `a-b/n`, plain numbers.
 * Day-of-week accepts 0–7 (0 and 7 are both Sunday). Field ranges:
 * minute 0–59, hour 0–23, day-of-month 1–31, month 1–12, day-of-week 0–7.
 *
 * Day-of-month / day-of-week follow the classic Vixie rule: when both are
 * restricted (not `*`) the schedule fires when EITHER matches; when only one
 * is restricted, that one decides; when neither is restricted, every day
 * matches. A combination that can never occur (e.g. 31 February) simply has
 * no next run instead of erroring at parse time.
 */
export interface CronSchedule {
  minute: Set<number>;
  hour: Set<number>;
  dayOfMonth: Set<number>;
  month: Set<number>;
  dayOfWeek: Set<number>;
  /** True when the field was a bare `*` (needed for the DOM/DOW OR rule). */
  domStar: boolean;
  dowStar: boolean;
  /** The expression as written, kept for display/storage. */
  expression: string;
}

const FIELD_DEFS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day of week', min: 0, max: 7 },
] as const;

function parseField(raw: string, min: number, max: number, label: string): { values: Set<number> } | { error: string } {
  const values = new Set<number>();
  const add = (v: number): string | undefined => {
    if (!Number.isInteger(v) || v < min || v > max) return `The ${label} field has a value outside the range ${min} to ${max}: ${v}.`;
    values.add(v);
    return undefined;
  };
  for (const part of raw.split(',')) {
    if (!part) return { error: `The ${label} field is empty.` };
    const [range, stepRaw] = part.split('/');
    let step = 1;
    if (stepRaw !== undefined) {
      if (stepRaw === '' || !/^\d+$/.test(stepRaw)) return { error: `The step in the ${label} field is not valid: "${part}".` };
      step = Number(stepRaw);
      if (step < 1) return { error: `The step in the ${label} field must be 1 or more.` };
    }
    let lo: number, hi: number;
    if (range === '*') { lo = min; hi = max; }
    else if (/^\d+$/.test(range!)) { lo = hi = Number(range); }
    else {
      const m = /^(\d+)-(\d+)$/.exec(range!);
      if (!m) return { error: `The ${label} field is not valid: "${part}".` };
      lo = Number(m[1]); hi = Number(m[2]);
      if (lo > hi) return { error: `The range in the ${label} field is reversed: "${part}".` };
    }
    if (lo < min || hi > max) return { error: `The ${label} field has a value outside the range ${min} to ${max}: "${part}".` };
    for (let v = lo; v <= hi; v += step) {
      const bad = add(v);
      if (bad) return { error: bad };
    }
  }
  if (values.size === 0) return { error: `The ${label} field is empty.` };
  return { values };
}

/** Parse a 5-field cron expression. Returns the schedule or the error to show the owner. */
export function parseCron(expression: string): { schedule: CronSchedule } | { error: string } {
  if (typeof expression !== 'string' || !expression.trim()) return { error: 'Enter a cron expression (5 fields: minute hour day month weekday).' };
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return { error: `Cron needs exactly 5 fields (minute hour day month weekday), got ${fields.length}.` };
  const sets: Set<number>[] = [];
  for (let i = 0; i < 5; i++) {
    const def = FIELD_DEFS[i]!;
    const parsed = parseField(fields[i]!, def.min, def.max, def.name);
    if ('error' in parsed) return { error: parsed.error };
    sets.push(parsed.values);
  }
  // Day-of-week 7 is Sunday, same as 0: normalise so matching only checks 0–6.
  const dow = sets[4]!;
  if (dow.has(7)) { dow.delete(7); dow.add(0); }
  return {
    schedule: {
      minute: sets[0]!, hour: sets[1]!, dayOfMonth: sets[2]!, month: sets[3]!, dayOfWeek: dow,
      domStar: fields[2] === '*', dowStar: fields[4] === '*', expression: expression.trim(),
    },
  };
}

/** Shape check only: the error string, or undefined when the expression parses. */
export function validateCron(expression: string): string | undefined {
  const r = parseCron(expression);
  return 'error' in r ? r.error : undefined;
}

const MINUTE_MS = 60_000;
/** Does this schedule fire in the minute containing `atMs` (UTC)? */
export function cronMatches(schedule: CronSchedule, atMs: number): boolean {
  const d = new Date(atMs);
  if (!schedule.minute.has(d.getUTCMinutes())) return false;
  if (!schedule.hour.has(d.getUTCHours())) return false;
  if (!schedule.month.has(d.getUTCMonth() + 1)) return false;
  const domMatch = schedule.dayOfMonth.has(d.getUTCDate());
  const dowMatch = schedule.dayOfWeek.has(d.getUTCDay());
  // Vixie rule: both restricted → either; one restricted → that one; neither → every day.
  if (!schedule.domStar && !schedule.dowStar) { if (!domMatch && !dowMatch) return false; }
  else if (!schedule.domStar) { if (!domMatch) return false; }
  else if (!schedule.dowStar) { if (!dowMatch) return false; }
  return true;
}

/**
 * Next firing minute strictly after `fromMs` (UTC, minute-aligned), or null
 * when no minute matches within a year (e.g. 31 February). Scans minute by
 * minute; at most ~527k cheap checks, once per schedule creation/update/fire.
 */
export function nextCronRun(schedule: CronSchedule, fromMs: number): number | null {
  let t = Math.floor(fromMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const end = t + 366 * 24 * 60 * MINUTE_MS;
  for (; t <= end; t += MINUTE_MS) {
    if (cronMatches(schedule, t)) return t;
  }
  return null;
}

/** Parse + next run in one call, for schedule creation/update. */
export function computeNextRunAt(expression: string, fromMs: number): { nextRunAt: number | null } | { error: string } {
  const parsed = parseCron(expression);
  if ('error' in parsed) return { error: parsed.error };
  return { nextRunAt: nextCronRun(parsed.schedule, fromMs) };
}
