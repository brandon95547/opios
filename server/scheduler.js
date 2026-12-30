// Sends scheduled messages when their time comes. A message set for once goes out itself. A weekly
// one stays as it is: each week a copy of it goes out with the updates no newsletter has carried
// yet, and a week with nothing new is skipped.
import { templateHasUpdates } from '../shared/render.js';
import { formatWhen, nextWeekly } from '../shared/schedule.js';
import { now, transaction } from './db.js';
import { readyToSend, startSending } from './delivery.js';

// Later than this (Opios was off), a send is missed rather than sent at an odd hour.
const LATE_LIMIT_MS = 6 * 3_600_000;

export function createScheduler({ db, settings, sender, log = console, everyMs = 30_000 }) {
  let timer = null;

  const due = db.prepare("SELECT * FROM campaigns WHERE status = 'draft' AND schedule_at <= ? ORDER BY schedule_at, id");

  function copy(message) {
    const { lastInsertRowid } = db.prepare(`INSERT INTO campaigns (subject, preheader, template_id, brand_id, body_html, audience, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(message.subject, message.preheader, message.template_id, message.brand_id, message.body_html,
      JSON.stringify(message.audience), now(), now());
    return { ...message, id: Number(lastInsertRowid), updates_mode: 'auto', update_ids: [] };
  }

  function run(row, at) {
    const weekly = row.schedule_repeat === 'weekly';
    const message = {
      ...row,
      audience: JSON.parse(row.audience),
      update_ids: JSON.parse(row.update_ids || '[]'),
      ...(weekly ? { updates_mode: 'auto', update_ids: [] } : {}),
    };
    const next = weekly ? nextWeekly(row.schedule_at, row.schedule_time, row.schedule_zone, at).toISOString() : null;
    const missed = `Nothing was sent on ${formatWhen(row.schedule_at, row.schedule_zone)}.`;
    // Moves a weekly message on to next week; one set for once becomes an ordinary draft again.
    const moveOn = (note) => db.prepare('UPDATE campaigns SET schedule_at = ?, schedule_note = ?, updated_at = ? WHERE id = ?')
      .run(next, note, now(), row.id);

    if (at - new Date(row.schedule_at) > LATE_LIMIT_MS) return moveOn(`${missed} Opios wasn’t running at that time.`);
    try {
      transaction(db, () => {
        const ready = readyToSend(db, settings, message);
        if (weekly && !(templateHasUpdates(ready.template.html) && ready.updates.list.length)) {
          moveOn(`${missed} There were no new updates to send.`);
          return;
        }
        startSending(db, settings, weekly ? copy(message) : message, ready);
        if (weekly) moveOn(null);
      });
    } catch (err) {
      // What a person can fix is said on the message; anything else is logged too.
      if (!err.status) log.error(`Scheduled message ${row.id}:`, err);
      moveOn(`${missed} ${err.status ? err.message : 'Something went wrong on the server.'}`);
    }
  }

  // Deals with every message whose time has come.
  function tick(at = new Date()) {
    for (const row of due.all(at.toISOString())) run(row, at);
    sender.kick();
  }

  const safeTick = () => {
    try { tick(); } catch (err) { log.error('Scheduled sends:', err); }
  };

  return {
    tick,
    start() {
      safeTick();
      timer = setInterval(safeTick, everyMs);
      timer.unref();
    },
    stop() {
      clearInterval(timer);
    },
  };
}
