// Wait estimates. The database decides what actually happens; these only
// predict it for display.
import type { Bathroom, Reservation, State } from './api';

export const MIN = 60_000;
export const GRACE = 2 * MIN;

export const waiting = (b: Bathroom, all: Reservation[]) =>
  all.filter((r) => r.bathroom === b.id && r.status === 'waiting').sort((x, y) => x.start - y.start);

/** First time from `from` with room for `minutes` between reservations. */
export function slot(b: Bathroom, all: Reservation[], from: number, minutes: number): number {
  for (const r of waiting(b, all)) if (from < r.end && from + minutes * MIN > r.start) from = r.end;
  return from;
}

/** When each person in line should get in. */
export function lineTimes(b: Bathroom, all: Reservation[], now: number): number[] {
  let at = b.visit ? Math.max(b.visit.until, now) : now;
  return b.line.map((entry) => {
    const start = slot(b, all, at, entry.minutes);
    at = start + entry.minutes * MIN;
    return start;
  });
}

/** When someone tapping `minutes` now would get in; `go` means straight away. */
export function newcomer(b: Bathroom, all: Reservation[], now: number, minutes: number): { at: number; go: boolean } {
  if (b.status === 'free' && slot(b, all, now, minutes) === now) return { at: now, go: true };
  const times = lineTimes(b, all, now);
  const last = b.line.at(-1);
  const after = last ? times.at(-1)! + last.minutes * MIN : b.visit ? Math.max(b.visit.until, now) : now;
  return { at: slot(b, all, after, minutes), go: false };
}

/** Deadline for the current countdown: check-in, turn, or sign-out. */
export function deadline(b: Bathroom, { reservations: all, turnMinutes = 2 }: State): number {
  if (b.visit) return b.visit.until + GRACE;
  if (b.status === 'held') return Math.max(waiting(b, all)[0]!.start, b.freeSince) + GRACE;
  // A reservation that starts sooner ends the turn early.
  if (b.status === 'turn') return Math.min(b.upAt! + turnMinutes * MIN, waiting(b, all)[0]?.start ?? Infinity);
  return Infinity;
}
