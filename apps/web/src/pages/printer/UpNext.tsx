import { Link } from 'react-router';
import { useQueue } from '../../lib/queue';

const SHOWN = 5;

/** What is queued for this printer, in queue order: the file, who asked, and what it is waiting for. */
export function UpNext({ printerId }: { printerId: string }) {
  const queue = useQueue();
  const mine = (queue.data ?? []).filter((e) => e.status === 'queued' && e.printer?.id === printerId);
  const more = mine.length - SHOWN;
  return (
    <section className="panel panel-pad" aria-label="Up next">
      <h2 className="pd-h2">
        Up next
        <Link to={`/printers/${printerId}/queue`} className="pd-h2-link">
          Queue
        </Link>
      </h2>
      {queue.isPending && (
        <div className="skeleton-stack" aria-busy="true" aria-label="Loading the queue">
          <span className="skeleton" />
        </div>
      )}
      {queue.isError && <p className="pd-ctl-err">{queue.error.message}</p>}
      {queue.data && mine.length === 0 && <p className="pd-next-empty">Nothing queued for this printer.</p>}
      {mine.length > 0 && (
        <ol className="pd-next">
          {mine.slice(0, SHOWN).map((e) => (
            <li key={e.id}>
              <span className="pd-next-file mono">{e.fileName}</span>
              <span className="pd-next-who">{e.user?.username}</span>
              {e.waiting && <span className="pd-next-why">{e.waiting.message}</span>}
            </li>
          ))}
        </ol>
      )}
      {more > 0 && (
        <Link to={`/printers/${printerId}/queue`} className="pd-next-more">
          {more} more in the queue
        </Link>
      )}
    </section>
  );
}
