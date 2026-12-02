/**
 * IANA time zones for the panel's own clock (milestone 22.4: the window of an
 * automatic geo rollout). `Intl.DateTimeFormat` is the check: it throws a
 * RangeError for a name it does not know.
 */

export const DEFAULT_PANEL_TIMEZONE = 'UTC';

export function isValidTimeZone(tz: string): boolean {
  // Intl also takes a bare offset (`+03:00`); the setting is a named zone, whose
  // offset follows the calendar.
  if (/^[+-]/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The wall-clock minute of the day (0..1439) in `tz` at `at`. */
export function minuteOfDayIn(at: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).formatToParts(at);
  const num = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return (num('hour') % 24) * 60 + num('minute');
}
