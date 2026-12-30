// Scheduled sends: a day and a clock time in one time zone, kept at that clock time week after
// week, through daylight saving changes. The server uses this to know when to send; the browser to
// show it.

const parts = (instant, zone) => Object.fromEntries(new Intl.DateTimeFormat('en-US', {
  timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
}).formatToParts(instant).map((p) => [p.type, p.value]));

// The day and clock time it is in a zone at an instant: { date: '2027-01-10', time: '09:00' }.
export function wallClock(instant, zone) {
  const p = parts(new Date(instant), zone);
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

// The instant a zone's clock reads that day and time. A time the clocks skip (spring forward)
// comes out an hour later; a time they repeat comes out the first time round.
export function instantAt(date, time, zone) {
  const wanted = Date.parse(`${date}T${time}:00Z`);
  const offset = (at) => {
    const wall = wallClock(at, zone);
    return Date.parse(`${wall.date}T${wall.time}:00Z`) - at;
  };
  const day = 86_400_000;
  const guesses = [wanted - offset(wanted - day), wanted - offset(wanted + day)];
  const exact = guesses.filter((at) => at + offset(at) === wanted);
  return new Date(exact.length ? Math.min(...exact) : guesses[0]);
}

export const addDays = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

// The first weekly slot after `after`, counting on from the slot at `from`.
export function nextWeekly(from, time, zone, after) {
  let { date } = wallClock(from, zone);
  let next;
  do {
    date = addDays(date, 7);
    next = instantAt(date, time, zone);
  } while (next <= after);
  return next;
}

export const formatWhen = (instant, zone) => new Intl.DateTimeFormat('en-US', {
  timeZone: zone || undefined, weekday: 'long', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
}).format(new Date(instant));
