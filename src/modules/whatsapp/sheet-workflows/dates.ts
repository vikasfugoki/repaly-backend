/** Sellers and their customers are in India, so every time of day here is Indian time. It has no summer time. */
const IST_MS = 330 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');

const YEAR_FIRST = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/;
const NUMBERS = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})(?!\d)/;
const DAY_MONTH =
  /^(?:[a-z]{3,9},?\s+)?(\d{1,2})(?:st|nd|rd|th)?[\s-]+([a-z]{3,9})\.?(?:,?[\s-]+(\d{4}|\d{2})(?![\d:]))?(?![a-z])/i;
const MONTH_DAY =
  /^(?:[a-z]{3,9},\s+)?([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4})(?!\d))?(?![\d:])/i;

export interface CalendarDate {
  /** Null for a date written without one, like a birthday: "10 Dec". */
  year: number | null;
  month: number;
  day: number;
}

/** Whether 03/04/2026 is 3 April or March 4. */
export type DayOrder = 'day_first' | 'month_first';

const daysIn = (month: number, year: number): number =>
  new Date(Date.UTC(year, month, 0)).getUTCDate();

function dateOf(
  year: string | undefined,
  month: number,
  day: number,
): CalendarDate | null {
  const full =
    year === undefined ? null : Number(year) + (year.length === 2 ? 2000 : 0);
  if (month < 1 || month > 12 || day < 1) return null;
  return day <= daysIn(month, full ?? 2000) ? { year: full, month, day } : null;
}

const monthOf = (name: string): number =>
  MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;

/**
 * How a column writes its dates. 25/12/2026 can only be day first and
 * 12/25/2026 only month first; when no value settles it, day first, as in India.
 */
export function dayOrderOf(values: string[]): DayOrder {
  for (const value of values) {
    const match = NUMBERS.exec(value.trim());
    if (!match) continue;
    if (Number(match[1]) > 12) return 'day_first';
    if (Number(match[2]) > 12) return 'month_first';
  }
  return 'day_first';
}

/** Reads "2026-12-25", "25/12/2026", "25 Dec 2026" or "Dec 25, 2026". A time after it is ignored. */
export function parseDate(value: string, order: DayOrder): CalendarDate | null {
  const text = value.trim();
  let match = YEAR_FIRST.exec(text);
  if (match) return dateOf(match[1], Number(match[2]), Number(match[3]));
  match = NUMBERS.exec(text);
  if (match) {
    const [first, second] = [Number(match[1]), Number(match[2])];
    return order === 'day_first'
      ? dateOf(match[3], second, first)
      : dateOf(match[3], first, second);
  }
  match = DAY_MONTH.exec(text);
  if (match) return dateOf(match[3], monthOf(match[2]), Number(match[1]));
  match = MONTH_DAY.exec(text);
  if (match) return dateOf(match[3], monthOf(match[1]), Number(match[2]));
  return null;
}

/** "9:5" is refused, "09:05" is fine. */
export const isTimeOfDay = (value: unknown): value is string =>
  typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

const minutesOf = (time: string): number =>
  Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

/** Midnight in India on the day `moment` falls on. */
const dayStart = (moment: number): number =>
  Math.floor((moment + IST_MS) / DAY_MS) * DAY_MS - IST_MS;

/** The first time after `now` that the clock in India shows `time`. */
export function nextTimeOfDay(time: string, now: number): number {
  const today = dayStart(now) + minutesOf(time) * 60_000;
  return today > now ? today : today + DAY_MS;
}

export function isBetween(from: string, to: string, now: number): boolean {
  const minute = Math.floor((now - dayStart(now)) / 60_000);
  return minute >= minutesOf(from) && minute < minutesOf(to);
}

export interface DateRule {
  /** Days after the date; before it when negative. */
  days: number;
  at: string;
  every_year: boolean;
}

/**
 * The moment a date rule is for, when it falls after `after` and not after
 * `until`; null otherwise. `day` names that day, to send for it once.
 */
export function dueMoment(
  date: CalendarDate,
  rule: DateRule,
  after: number,
  until: number,
): { moment: number; day: string } | null {
  const thisYear = new Date(until + IST_MS).getUTCFullYear();
  const years = rule.every_year
    ? [thisYear - 1, thisYear, thisYear + 1]
    : date.year === null
      ? []
      : [date.year];
  for (const year of years) {
    // 29 February is kept on the 28th in other years.
    const day = Math.min(date.day, daysIn(date.month, year));
    const start = Date.UTC(year, date.month - 1, day + rule.days) - IST_MS;
    const moment = start + minutesOf(rule.at) * 60_000;
    if (moment > after && moment <= until) {
      return {
        moment,
        day: new Date(start + IST_MS).toISOString().slice(0, 10),
      };
    }
  }
  return null;
}
