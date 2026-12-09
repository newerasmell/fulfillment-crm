import { z } from "zod";
import { zonedDay, zonedDayEnd, zonedDayStart, zonedInstant, zonedMsIntoDay } from "@/lib/tz";

/**
 * Начало (home dashboard, owner spec 2026-12-09): day and period boundaries in the ACCOUNT time zone
 * (Account.timezone, default Europe/Sofia) — never the server's UTC day. Pure and DST-safe (Intl only).
 *
 * "Today" runs from local midnight to now; "yesterday" is compared UP TO THE SAME WALL-CLOCK TIME (so 10:15 today
 * is compared with yesterday 00:00–10:15, not with the whole of yesterday). A period that contains today is cut the
 * same way: its previous equal-length period ends at the same wall-clock time on its own last day.
 */

const DAY = 86_400_000;

export const PERIODS = ["thisWeek", "lastWeek", "last7", "last30", "thisMonth", "lastMonth"] as const;
export type Period = (typeof PERIODS)[number];
/** Default: the last 7 days (today included) — always current, never empty on a Monday morning. */
export const DEFAULT_PERIOD: Period = "last7";

export function parsePeriod(raw: unknown): Period {
  const p = z.enum(PERIODS).safeParse(raw);
  return p.success ? p.data : DEFAULT_PERIOD;
}

/** Pure: day string `n` days after `day` (calendar arithmetic, no time zone involved). */
export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
}

/** Pure: ISO weekday of a calendar day, Monday = 1 … Sunday = 7. */
export function isoWeekday(day: string): number {
  return new Date(`${day}T00:00:00Z`).getUTCDay() || 7;
}

export interface Window {
  /** First local day, inclusive (YYYY-MM-DD). */
  from: string;
  /** Last local day, inclusive. */
  to: string;
  /** Instant of local midnight starting `from`. */
  start: Date;
  /** Exclusive end: local midnight after `to`, or `now` (or the same wall-clock time) for a window cut at now. */
  end: Date;
  days: number;
}

export interface TodayWindows {
  today: Window;
  /** Yesterday from midnight up to the same wall-clock time as now. */
  yesterday: Window;
  /** Milliseconds since local midnight now (for "до 10:15" labels). */
  msIntoDay: number;
}

export function todayWindows(now: Date, tz: string): TodayWindows {
  const day = zonedDay(now, tz);
  const msIntoDay = zonedMsIntoDay(now, tz);
  const y = addDays(day, -1);
  const yStart = zonedDayStart(y, tz);
  // On a DST night the same wall-clock time may not exist / be ambiguous: never run past yesterday's end.
  const yCut = new Date(Math.min(zonedInstant(y, msIntoDay, tz).getTime(), zonedDayStart(day, tz).getTime()));
  return {
    today: { from: day, to: day, start: zonedDayStart(day, tz), end: now, days: 1 },
    yesterday: {
      from: y,
      to: y,
      start: yStart,
      end: new Date(Math.max(yCut.getTime(), yStart.getTime())),
      days: 1,
    },
    msIntoDay,
  };
}

export interface PeriodWindows {
  period: Period;
  current: Window;
  previous: Window;
  /** The current window ends now (it contains today): the previous one is cut at the same wall-clock time. */
  cutAtNow: boolean;
}

/**
 * Pure: the days of a period preset and the previous period it is compared with. Weeks start on Monday. Rolling
 * presets (last 7 / 30 days) compare with the n days just before; calendar presets with the same calendar span one
 * week / month earlier (this week Mon–Wed ↔ last week Mon–Wed; this month 1–9 ↔ last month 1–9).
 */
export function periodWindows(period: Period, now: Date, tz: string): PeriodWindows {
  const today = zonedDay(now, tz);
  const monthStart = `${today.slice(0, 7)}-01`;
  let from: string;
  let to: string;
  switch (period) {
    case "thisWeek":
      from = addDays(today, 1 - isoWeekday(today));
      to = today;
      break;
    case "lastWeek":
      to = addDays(today, -isoWeekday(today));
      from = addDays(to, -6);
      break;
    case "last30":
      from = addDays(today, -29);
      to = today;
      break;
    case "thisMonth":
      from = monthStart;
      to = today;
      break;
    case "lastMonth":
      to = addDays(monthStart, -1);
      from = `${to.slice(0, 7)}-01`;
      break;
    default:
      from = addDays(today, -6);
      to = today;
  }
  const days = daysBetween(from, to);
  const cutAtNow = to === today;
  // The previous period: same weekdays a week earlier for weeks; the same days of the previous month for months
  // (clamped to its end; „предния месец“ compares with the whole month before); the n days before otherwise.
  let pFrom: string;
  let pTo: string;
  if (period === "thisWeek" || period === "lastWeek") {
    pFrom = addDays(from, -7);
    pTo = addDays(to, -7);
  } else if (period === "thisMonth" || period === "lastMonth") {
    const prevEnd = addDays(from, -1);
    pFrom = `${prevEnd.slice(0, 7)}-01`;
    pTo = period === "lastMonth" ? prevEnd : minDay(addDays(pFrom, days - 1), prevEnd);
  } else {
    pFrom = addDays(from, -days);
    pTo = addDays(to, -days);
  }
  const current: Window = {
    from,
    to,
    start: zonedDayStart(from, tz),
    end: cutAtNow ? now : zonedDayEnd(to, tz),
    days,
  };
  const pStart = zonedDayStart(pFrom, tz);
  // Cut at the same wall-clock time on its last day, unless the previous period was clamped shorter (month end).
  const sameLength = daysBetween(pFrom, pTo) === days;
  const pEnd =
    cutAtNow && sameLength
      ? new Date(
          Math.min(zonedInstant(pTo, zonedMsIntoDay(now, tz), tz).getTime(), zonedDayEnd(pTo, tz).getTime()),
        )
      : zonedDayEnd(pTo, tz);
  return {
    period,
    current,
    previous: { from: pFrom, to: pTo, start: pStart, end: pEnd, days: daysBetween(pFrom, pTo) },
    cutAtNow,
  };
}

const minDay = (a: string, b: string) => (a < b ? a : b);

/** Pure: number of calendar days from `from` to `to`, both included. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY) + 1;
}

/** Pure: the last `n` local days ending today (oldest first). */
export function lastDays(now: Date, tz: string, n: number): string[] {
  const today = zonedDay(now, tz);
  return Array.from({ length: n }, (_, i) => addDays(today, i - (n - 1)));
}

export interface Change {
  direction: "up" | "down" | "same";
  /** Absolute difference, signed. */
  diff: number;
  /** Whole percent of the previous value, signed; null when the previous value is 0 (no base to compare). */
  pct: number | null;
}

/** Pure: change of `now` against `before` (previous = 0 → pct null, shown as "new"). */
export function change(now: number, before: number): Change {
  const diff = now - before;
  const direction = diff > 0 ? "up" : diff < 0 ? "down" : "same";
  const pct = before === 0 ? (now === 0 ? 0 : null) : Math.round((diff / before) * 100);
  return { direction, diff, pct };
}

/** Pure: a signed number with a real minus sign (U+2212): +2, −117, 0. */
export function signed(n: number): string {
  return n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : "0";
}

/** Pure: "+22% (+2)" / "−20% (−117)" / "+3" when there is no base. */
export function formatChange(c: Change): string {
  return c.pct === null ? signed(c.diff) : `${signed(c.pct)}% (${signed(c.diff)})`;
}
