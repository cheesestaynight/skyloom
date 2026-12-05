import { describe, expect, it } from 'vitest';
import { cronMatches, nextCronRun, parseCron, validateCron } from '../src/cron.ts';

/** Monday 2026-12-07 09:00 UTC; a Monday, so DOW checks are easy to read. */
const MON_0900 = Date.UTC(2026, 11, 7, 9, 0);
const FRI_0830 = Date.UTC(2026, 11, 4, 8, 30);

function mustParse(expr: string) {
  const r = parseCron(expr);
  if ('error' in r) throw new Error(r.error);
  return r.schedule;
}

describe('parseCron', () => {
  it('accepts the 5-field form with *, steps, lists, ranges and ranges with steps', () => {
    expect(parseCron('0 9 * * 1')).toMatchObject({});
    expect(parseCron('*/15 * * * *')).toMatchObject({});
    expect(parseCron('0 9,18 * * 1-5')).toMatchObject({});
    expect(parseCron('0 0 1-7/2 * *')).toMatchObject({});
    expect(validateCron('0 9 * * 1')).toBeUndefined();
  });
  it('rejects the wrong field count and out-of-range values', () => {
    expect(validateCron('0 9 * *')).toMatch(/5 trường/);
    expect(validateCron('0 9 * * 1 2')).toMatch(/5 trường/);
    expect(validateCron('60 9 * * *')).toMatch(/phút/);
    expect(validateCron('0 24 * * *')).toMatch(/giờ/);
    expect(validateCron('0 9 0 * *')).toMatch(/ngày trong tháng/);
    expect(validateCron('0 9 * 13 *')).toMatch(/tháng/);
    expect(validateCron('0 9 * * 8')).toMatch(/ngày trong tuần/);
    expect(validateCron('0 9 * * MON')).toMatch(/ngày trong tuần/);
    expect(validateCron('')).toMatch(/cron/);
  });
  it('rejects bad steps, reversed ranges and empty parts', () => {
    expect(validateCron('*/0 * * * *')).toMatch(/Bước nhảy/);
    expect(validateCron('*/x * * * *')).toMatch(/Bước nhảy/);
    expect(validateCron('10-5 * * * *')).toMatch(/ngược/);
    expect(validateCron('0,,30 * * * *')).toMatch(/trống/);
    expect(validateCron('0 9 * * 1-')).toMatch(/không hợp lệ/);
  });
  it('treats day-of-week 7 as Sunday, same as 0', () => {
    const sunday = new Date(Date.UTC(2026, 11, 6, 12, 0)); // a Sunday
    expect(cronMatches(mustParse('0 12 * * 7'), sunday.getTime())).toBe(true);
    expect(cronMatches(mustParse('0 12 * * 0'), sunday.getTime())).toBe(true);
    expect(cronMatches(mustParse('0 12 * * 1'), sunday.getTime())).toBe(false);
  });
});

describe('cronMatches', () => {
  it('matches minute/hour/month and the every-day default', () => {
    const s = mustParse('30 8 * * *');
    expect(cronMatches(s, FRI_0830)).toBe(true);
    expect(cronMatches(s, FRI_0830 + 60_000)).toBe(false); // 08:31
    expect(cronMatches(s, Date.UTC(2026, 11, 5, 8, 30))).toBe(true); // any day
  });
  it('matches a step: every 15 minutes', () => {
    const s = mustParse('*/15 * * * *');
    expect(cronMatches(s, Date.UTC(2026, 11, 4, 8, 0))).toBe(true);
    expect(cronMatches(s, Date.UTC(2026, 11, 4, 8, 15))).toBe(true);
    expect(cronMatches(s, Date.UTC(2026, 11, 4, 8, 16))).toBe(false);
  });
  it('day-of-month and day-of-week both restricted fire on EITHER (Vixie rule)', () => {
    const s = mustParse('0 12 15 * 1'); // the 15th OR any Monday
    expect(cronMatches(s, Date.UTC(2026, 11, 7, 12, 0))).toBe(true); // Monday the 7th: DOW matches
    expect(cronMatches(s, Date.UTC(2026, 11, 15, 12, 0))).toBe(true); // the 15th (a Tuesday): DOM matches
    expect(cronMatches(s, Date.UTC(2026, 11, 8, 12, 0))).toBe(false); // Tuesday the 8th: neither
  });
  it('only one of DOM/DOW restricted decides alone', () => {
    const dom = mustParse('0 12 15 * *');
    expect(cronMatches(dom, Date.UTC(2026, 11, 15, 12, 0))).toBe(true);
    expect(cronMatches(dom, Date.UTC(2026, 11, 7, 12, 0))).toBe(false); // Monday but not the 15th
    const dow = mustParse('0 12 * * 1');
    expect(cronMatches(dow, MON_0900 + 3 * 3600_000)).toBe(true); // Monday 12:00
    expect(cronMatches(dow, Date.UTC(2026, 11, 8, 12, 0))).toBe(false); // Tuesday
  });
});

describe('nextCronRun', () => {
  it('finds next Monday 09:00 from Friday 08:30', () => {
    expect(nextCronRun(mustParse('0 9 * * 1'), FRI_0830)).toBe(MON_0900);
  });
  it('is strictly after the from-minute: a matching minute does not return itself', () => {
    expect(nextCronRun(mustParse('0 9 * * 1'), MON_0900)).toBe(MON_0900 + 7 * 24 * 3600_000);
    expect(nextCronRun(mustParse('* * * * *'), FRI_0830)).toBe(FRI_0830 + 60_000);
  });
  it('finds the first of the month and a monthly step', () => {
    expect(nextCronRun(mustParse('0 0 1 * *'), FRI_0830)).toBe(Date.UTC(2027, 0, 1, 0, 0));
    expect(nextCronRun(mustParse('0 0 * */2 *'), Date.UTC(2026, 11, 4, 0, 0))).toBe(Date.UTC(2027, 0, 1, 0, 0)); // next odd month (Jan)
  });
  it('returns null for a date that can never occur (31 February)', () => {
    expect(nextCronRun(mustParse('0 0 31 2 *'), FRI_0830)).toBeNull();
  });
  it('a daily schedule from just after its time fires tomorrow, not today', () => {
    expect(nextCronRun(mustParse('0 9 * * *'), Date.UTC(2026, 11, 4, 9, 1))).toBe(Date.UTC(2026, 11, 5, 9, 0));
  });
});
