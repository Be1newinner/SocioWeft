/** Dates for Search Console, which takes only YYYY-MM-DD. */

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return isoDay(d);
}

function checkDay(name: string, day: string): void {
  if (!ISO.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`)) || isoDay(new Date(`${day}T00:00:00Z`)) !== day) {
    throw new Error(`${name} must be a date like 2026-12-01.`);
  }
}

/**
 * The range to ask for: end defaults to yesterday (UTC), start to `days - 1`
 * days before the end. Search Console keeps about 16 months.
 */
export function searchConsoleRange(start: string | undefined, end: string | undefined, days: number, now: Date = new Date()): { start: string; end: string } {
  const endDay = end ?? addDays(isoDay(now), -1);
  checkDay("end_date", endDay);
  const startDay = start ?? addDays(endDay, -(days - 1));
  checkDay("start_date", startDay);
  if (startDay > endDay) throw new Error("start_date is after end_date.");
  return { start: startDay, end: endDay };
}
