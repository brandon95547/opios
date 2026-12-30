// Scheduled sends: the clock arithmetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { instantAt, nextWeekly, wallClock } from '../shared/schedule.js';

const zone = 'America/New_York';

test('a day and time in a zone become the right instant, and back', () => {
  assert.equal(instantAt('2027-01-10', '09:00', zone).toISOString(), '2027-01-10T14:00:00.000Z');
  assert.deepEqual(wallClock('2027-01-10T14:00:00.000Z', zone), { date: '2027-01-10', time: '09:00' });
  // A time the clocks skip comes out an hour later; a repeated one, the first time round.
  assert.equal(instantAt('2027-03-14', '02:30', zone).toISOString(), '2027-03-14T07:30:00.000Z');
  assert.equal(instantAt('2027-11-07', '01:30', zone).toISOString(), '2027-11-07T05:30:00.000Z');
});

test('weekly keeps the clock time through daylight saving, and passes over missed weeks', () => {
  const next = (from, after) => nextWeekly(from, '09:00', zone, new Date(after)).toISOString();
  assert.equal(next('2027-03-07T14:00:00Z', '2027-03-07T14:00:05Z'), '2027-03-14T13:00:00.000Z');
  assert.equal(next('2027-10-31T13:00:00Z', '2027-10-31T13:00:05Z'), '2027-11-07T14:00:00.000Z');
  assert.equal(next('2027-01-03T14:00:00Z', '2027-01-20T00:00:00Z'), '2027-01-24T14:00:00.000Z');
});
