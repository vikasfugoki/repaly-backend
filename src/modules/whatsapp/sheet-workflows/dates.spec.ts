import { describe, expect, it } from '@jest/globals';
import {
  dayOrderOf,
  dueMoment,
  isBetween,
  isTimeOfDay,
  nextTimeOfDay,
  parseDate,
} from './dates';

const at = (iso: string) => Date.parse(iso);

describe('parseDate', () => {
  const christmas = { year: 2026, month: 12, day: 25 };

  it.each([
    '2026-12-25',
    '2026/12/25 14:30',
    '2026-12-25T00:00:00Z',
    '25/12/2026',
    '25-12-26',
    '25.12.2026 10:00',
    '25 Dec 2026',
    '25-Dec-2026',
    '25th December, 2026',
    'Fri, 25 Dec 2026',
    'Dec 25, 2026',
    'December 25 2026',
    'Friday, December 25, 2026',
  ])('reads %s', (text) => {
    expect(parseDate(text, 'day_first')).toEqual(christmas);
  });

  it('reads a date without a year as one that has none', () => {
    const birthday = { year: null, month: 12, day: 10 };
    expect(parseDate('10 Dec', 'day_first')).toEqual(birthday);
    expect(parseDate('December 10', 'day_first')).toEqual(birthday);
    expect(parseDate('10 Dec 14:30', 'day_first')).toEqual(birthday);
  });

  it.each([
    '',
    'soon',
    '31/02/2026',
    '2026-13-01',
    '0/1/2026',
    'ORD-1001',
    '12',
    '10 boxes',
  ])('takes "%s" for no date', (text) => {
    expect(parseDate(text, 'day_first')).toBeNull();
  });

  it('goes by the order of the column when a date could be read both ways', () => {
    expect(parseDate('03/04/2026', 'day_first')).toMatchObject({
      month: 4,
      day: 3,
    });
    expect(parseDate('03/04/2026', 'month_first')).toMatchObject({
      month: 3,
      day: 4,
    });
  });
});

describe('dayOrderOf', () => {
  it('is settled by the first value that can only be read one way', () => {
    expect(dayOrderOf(['03/04/2026', '12/25/2026'])).toBe('month_first');
    expect(dayOrderOf(['03/04/2026', '25/12/2026'])).toBe('day_first');
  });

  it('is day first when nothing settles it', () => {
    expect(dayOrderOf(['', '03/04/2026', '10 Dec 2026'])).toBe('day_first');
  });
});

describe('times of day, in India', () => {
  it('accepts 24-hour times only', () => {
    expect(isTimeOfDay('09:05')).toBe(true);
    expect(isTimeOfDay('23:59')).toBe(true);
    for (const bad of ['9:05', '24:00', '10:60', '', null, 10]) {
      expect(isTimeOfDay(bad)).toBe(false);
    }
  });

  it('finds the next time the clock shows it', () => {
    // 04:30 UTC is 10:00 in India.
    expect(nextTimeOfDay('10:00', at('2026-12-19T04:00:00Z'))).toBe(
      at('2026-12-19T04:30:00Z'),
    );
    expect(nextTimeOfDay('10:00', at('2026-12-19T04:30:00Z'))).toBe(
      at('2026-12-20T04:30:00Z'),
    );
    // 20:00 UTC is already the next day in India.
    expect(nextTimeOfDay('01:00', at('2026-12-19T20:00:00Z'))).toBe(
      at('2026-12-20T19:30:00Z'),
    );
  });

  it('knows when it is between two times', () => {
    expect(isBetween('09:00', '21:00', at('2026-12-19T03:29:00Z'))).toBe(false);
    expect(isBetween('09:00', '21:00', at('2026-12-19T03:30:00Z'))).toBe(true);
    expect(isBetween('09:00', '21:00', at('2026-12-19T15:30:00Z'))).toBe(false);
  });
});

describe('dueMoment', () => {
  const rule = (changes: object = {}) => ({
    days: 0,
    at: '10:00',
    every_year: false,
    ...changes,
  });
  const date = { year: 2026, month: 12, day: 25 };

  it('is due once its moment has passed since the last look, and not again', () => {
    const before = at('2026-12-25T04:20:00Z');
    const after = at('2026-12-25T04:35:00Z');
    expect(dueMoment(date, rule(), before, after)).toEqual({
      moment: at('2026-12-25T04:30:00Z'),
      day: '2026-12-25',
    });
    expect(dueMoment(date, rule(), after, after + 900_000)).toBeNull();
    expect(dueMoment(date, rule(), before - 900_000, before)).toBeNull();
  });

  it('counts days before and after, across a month or a year', () => {
    const window = (day: string) =>
      [at(`${day}T04:00:00Z`), at(`${day}T05:00:00Z`)] as const;
    expect(
      dueMoment(date, rule({ days: -3 }), ...window('2026-12-22'))?.day,
    ).toBe('2026-12-22');
    expect(
      dueMoment(date, rule({ days: 7 }), ...window('2027-01-01'))?.day,
    ).toBe('2027-01-01');
  });

  it('comes back every year when asked to, also around new year', () => {
    const yearly = rule({ every_year: true });
    const birthday = { year: 1990, month: 1, day: 1 };
    expect(
      dueMoment(
        birthday,
        yearly,
        at('2027-01-01T04:00:00Z'),
        at('2027-01-01T05:00:00Z'),
      )?.day,
    ).toBe('2027-01-01');
    expect(
      dueMoment(
        birthday,
        { ...yearly, days: -1 },
        at('2026-12-31T04:00:00Z'),
        at('2026-12-31T05:00:00Z'),
      )?.day,
    ).toBe('2026-12-31');
    expect(
      dueMoment(
        { year: null, month: 2, day: 29 },
        yearly,
        at('2027-02-28T04:00:00Z'),
        at('2027-02-28T05:00:00Z'),
      )?.day,
    ).toBe('2027-02-28');
  });

  it('is never due for a date without a year, unless it is yearly', () => {
    const day = { year: null, month: 12, day: 25 };
    expect(
      dueMoment(
        day,
        rule(),
        at('2026-12-25T04:00:00Z'),
        at('2026-12-25T05:00:00Z'),
      ),
    ).toBeNull();
  });
});
