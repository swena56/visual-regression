import { describe, expect, it } from 'vitest';
import { nextCronTime, parseCron, validateCron } from '../src/server/services/cron.js';

const next = (expr: string, tz: string, after: string) => nextCronTime(parseCron(expr), tz, new Date(after)).toISOString();

describe('cron expressions', () => {
  it('parses lists, ranges, steps and names', () => {
    const s = parseCron('*/15 9-17/4 1,15 jan-mar MON-fri');
    expect([...s.minutes]).toEqual([0, 15, 30, 45]);
    expect([...s.hours]).toEqual([9, 13, 17]);
    expect([...s.days]).toEqual([1, 15]);
    expect([...s.months]).toEqual([1, 2, 3]);
    expect([...s.weekdays]).toEqual([1, 2, 3, 4, 5]);
    expect([...parseCron('0 0 * * 7').weekdays]).toEqual([0]);
    expect([...parseCron('5/20 * * * *').minutes]).toEqual([5, 25, 45]);
  });

  it('rejects malformed expressions with a readable reason', () => {
    expect(() => parseCron('0 6 * *')).toThrow(/5 fields/);
    expect(() => parseCron('60 * * * *')).toThrow(/minute: 60 is outside 0-59/);
    expect(() => parseCron('0 5-1 * * *')).toThrow(/backwards/);
    expect(() => parseCron('0 * * * funday')).toThrow(/day of week/);
    expect(() => parseCron('*/0 * * * *')).toThrow(/step/);
    expect(() => validateCron('0 6 * * *', 'Nowhere/City')).toThrow(/unknown time zone/);
    expect(() => validateCron('*/2 * * * *', 'UTC')).toThrow(/every 5 minutes/);
    expect(() => validateCron('0,1 6 * * *', 'UTC')).toThrow(/every 5 minutes/);
    expect(() => validateCron('0 0 30 2 *', 'UTC')).toThrow(/never matches/);
    // 23:58 then 00:00 the next hour only if hour 0 also fires; a single hour is fine.
    expect(() => validateCron('0,58 6 * * *', 'UTC')).not.toThrow();
  });

  it('finds the next time in UTC and in other zones', () => {
    expect(next('0 6 * * *', 'UTC', '2026-12-18T05:59:00Z')).toBe('2026-12-18T06:00:00.000Z');
    expect(next('0 6 * * *', 'UTC', '2026-12-18T06:00:00Z')).toBe('2026-12-19T06:00:00.000Z');
    // 2026-12-18 is a Friday: the next weekday is Monday the 21st.
    expect(next('30 6 * * 1-5', 'UTC', '2026-12-18T07:00:00Z')).toBe('2026-12-21T06:30:00.000Z');
    expect(next('0 9 * * *', 'America/New_York', '2026-12-18T00:00:00Z')).toBe('2026-12-18T14:00:00.000Z');
    expect(next('0 9 * * *', 'Asia/Kolkata', '2026-12-18T00:00:00Z')).toBe('2026-12-18T03:30:00.000Z');
    expect(next('0 0 1 * *', 'UTC', '2026-12-18T00:00:00Z')).toBe('2027-01-01T00:00:00.000Z');
  });

  it('matches either day field when both are restricted', () => {
    // The 1st of the month or any Monday: after Friday 2026-12-18, Monday the 21st comes first.
    expect(next('0 0 1 * mon', 'UTC', '2026-12-18T00:00:00Z')).toBe('2026-12-21T00:00:00.000Z');
  });

  it('handles daylight-saving changes', () => {
    // Europe/Berlin springs forward on 2027-03-28 at 02:00 -> 03:00; 02:30 does not exist that day.
    expect(next('30 2 * * *', 'Europe/Berlin', '2027-03-27T12:00:00Z')).toBe('2027-03-29T00:30:00.000Z');
    // 09:00 local is 08:00 UTC before the change and 07:00 UTC after it.
    expect(next('0 9 * * *', 'Europe/Berlin', '2027-03-27T12:00:00Z')).toBe('2027-03-28T07:00:00.000Z');
    // Fall back on 2027-10-31 at 03:00 -> 02:00: 02:30 occurs twice and fires on each occurrence.
    const first = next('30 2 * * *', 'Europe/Berlin', '2027-10-30T12:00:00Z');
    expect(first).toBe('2027-10-31T00:30:00.000Z');
    expect(next('30 2 * * *', 'Europe/Berlin', first)).toBe('2027-10-31T01:30:00.000Z');
  });
});
