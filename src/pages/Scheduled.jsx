// A message waiting for its time: when it goes out, and the way to call it off.
import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { CalendarX, ChevronLeft } from 'lucide-react';
import { api } from '../api.js';
import { formatWhen } from '../../shared/schedule.js';
import { Badge, PageHeader, useToast } from '../ui.jsx';

export default function Scheduled({ message: m, reload }) {
  const toast = useToast();
  const weekly = m.schedule_repeat === 'weekly';

  // Once its time passes, the page shows what happened.
  useEffect(() => {
    const timer = setInterval(reload, 30_000);
    return () => clearInterval(timer);
  }, [reload]);

  async function cancel() {
    try {
      await api.del(`/api/campaigns/${m.id}/schedule`);
      toast('Schedule cancelled. It’s a draft again.');
      reload();
    } catch (err) { toast(err.message, 'error'); }
  }

  return (
    <>
      <PageHeader title={m.subject} back={<Link to="/messages" className="back" aria-label="All messages"><ChevronLeft size={20} /></Link>}>
        <button type="button" className="button" onClick={cancel}><CalendarX size={17} aria-hidden="true" />Cancel schedule</button>
      </PageHeader>
      {m.schedule_note && <p className="note note-warn" role="alert">{m.schedule_note}</p>}
      <section className="card stack">
        <div className="report-head">
          <Badge status="scheduled" />
          <span>{weekly ? 'Every week. Next: ' : 'Goes out '}<strong>{formatWhen(m.schedule_at, m.schedule_zone)}</strong></span>
        </div>
        <p className="muted">
          {weekly
            ? 'Each week a copy goes out with the updates no newsletter has carried yet, and shows in Messages with its report. A week with nothing new is skipped.'
            : 'It goes to whoever is subscribed among its recipients at that time.'}
          {' '}Opios has to be running then. To change the message or the time, cancel the schedule first.
        </p>
      </section>
    </>
  );
}
