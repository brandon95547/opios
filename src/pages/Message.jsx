// One message: the editor while it is a draft, its time once scheduled, the sending report once
// it is sent.
import { Link, useParams } from 'react-router-dom';
import { api } from '../api.js';
import { ErrorNote, Loading, useLoad } from '../ui.jsx';
import Compose from './Compose.jsx';
import Report from './Report.jsx';
import Scheduled from './Scheduled.jsx';

export default function Message() {
  const { id } = useParams();
  const message = useLoad(() => api.get(`/api/campaigns/${id}`), [id]);
  if (message.error) {
    return (
      <ErrorNote error={message.error} onRetry={message.reload}>
        <Link to="/messages" className="button button-small">All messages</Link>
      </ErrorNote>
    );
  }
  if (!message.data) return <Loading />;
  if (message.data.status === 'draft' && message.data.schedule_at) return <Scheduled key={id} message={message.data} reload={message.reload} />;
  return message.data.status === 'draft'
    ? <Compose key={id} message={message.data} onSent={message.reload} />
    : <Report key={id} message={message.data} reload={message.reload} />;
}
