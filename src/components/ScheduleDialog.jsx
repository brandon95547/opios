// Choosing when a draft goes out: once, or every week at that day and time.
import { useState } from 'react';
import { CalendarClock } from 'lucide-react';
import { addDays, formatWhen, instantAt, wallClock } from '../../shared/schedule.js';
import { Dialog, plural } from '../ui.jsx';

export default function ScheduleDialog({ onClose, onSchedule, count, subject, brand, hasUpdates, timeZone }) {
  const zone = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const [today] = useState(() => wallClock(Date.now(), zone).date);
  const [date, setDate] = useState(() => addDays(today, 1));
  const [time, setTime] = useState('09:00');
  const [weekly, setWeekly] = useState(hasUpdates);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e) {
    e.preventDefault();
    setError('');
    if (instantAt(date, time, zone) <= new Date()) return setError('Choose a time that hasn’t passed.');
    setBusy(true);
    try {
      await onSchedule({ date, time, repeat: weekly ? 'weekly' : '', time_zone: zone });
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <Dialog open onClose={onClose} title="Schedule this message">
      <form className="stack" onSubmit={submit}>
        <p className="dialog-text">“{subject}” to <strong>{plural(count, 'person', 'people')}</strong>{brand ? ` subscribed to ${brand.name}` : ''}, as things stand now.</p>
        <div className="field-row">
          <label className="field">
            <span className="field-label">{weekly ? 'First send' : 'Day'}</span>
            <input type="date" value={date} min={today} onChange={(e) => setDate(e.target.value)} required data-autofocus />
          </label>
          <label className="field">
            <span className="field-label">Time</span>
            <input type="time" value={time} onChange={(e) => setTime(e.target.value)} required />
          </label>
        </div>
        <label className="check"><input type="checkbox" checked={weekly} disabled={!hasUpdates} onChange={(e) => setWeekly(e.target.checked)} />Repeat every week</label>
        <p className="dialog-text muted">
          {date && time ? `${formatWhen(instantAt(date, time, zone), zone)}. ` : ''}
          {weekly
            ? 'Each week it sends by itself, with the updates no newsletter has carried yet. A week with nothing new is skipped.'
            : !hasUpdates && 'To repeat weekly, the template needs a place for product updates.'}
        </p>
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="button" onClick={onClose}>Not yet</button>
          <button type="submit" className="button button-primary" disabled={busy}><CalendarClock size={17} aria-hidden="true" />{busy ? 'Scheduling…' : 'Schedule'}</button>
        </div>
      </form>
    </Dialog>
  );
}
