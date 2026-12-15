/**
 * Calendar days in a time zone (e.g. Europe/Kyiv) without a date library:
 * which local day an instant falls on, and the instant a local day starts.
 * Daylight saving changes are handled through Intl.
 */

const formatters = new Map();

function formatter(timeZone) {
  if (!formatters.has(timeZone)) {
    formatters.set(timeZone, new Intl.DateTimeFormat('en-CA', {
      timeZone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }));
  }
  return formatters.get(timeZone);
}

function parts(date, timeZone) {
  const out = {};
  for (const { type, value } of formatter(timeZone).formatToParts(date)) out[type] = value;
  return out;
}

/** Whether Intl knows this time zone. */
export function isTimeZone(timeZone) {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** The local calendar day of an instant: 'YYYY-MM-DD'. */
export function zonedDay(date, timeZone) {
  const p = parts(date, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

/** Offset of the zone from UTC at an instant, in ms (Kyiv: +2 h or +3 h). */
function offsetAt(date, timeZone) {
  const p = parts(date, timeZone);
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** The instant a local day 'YYYY-MM-DD' starts (local midnight). */
export function zonedDayStart(day, timeZone) {
  const [year, month, date] = day.split('-').map(Number);
  const midnightUtc = Date.UTC(year, month - 1, date);
  // Two passes: the offset at the guess may differ from the one at midnight.
  let guess = midnightUtc - offsetAt(new Date(midnightUtc), timeZone);
  guess = midnightUtc - offsetAt(new Date(guess), timeZone);
  return new Date(guess);
}

/** 'YYYY-MM-DD' plus n calendar days. */
export function addDays(day, n) {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, date + n)).toISOString().slice(0, 10);
}
