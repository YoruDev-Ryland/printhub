import { Link } from 'react-router';
import { TaskBar, TaskState } from '../../components/MaintenanceList';
import { progressLine, usePrinterMaintenance } from '../../lib/maintenance';
import { printerPath } from '../PrinterDetail';

/** The printer's tasks that need attention soon; nothing at all while every task is fine (or still loading). */
export function MaintenancePanel({ printerId }: { printerId: string }) {
  const tasks = usePrinterMaintenance(printerId);
  const pending = (tasks.data ?? []).filter((t) => t.state !== 'ok');
  if (pending.length === 0) return null;
  return (
    <section className="panel panel-pad" aria-label="Maintenance">
      <h2 className="pd-h2">
        Maintenance
        <Link to={`${printerPath(printerId)}/maintenance`} className="pd-h2-link">
          All tasks
        </Link>
      </h2>
      <ul className="mpanel">
        {pending.map((t) => (
          <li key={t.id} aria-label={t.name}>
            <span className="mpanel-name">{t.name}</span>
            <TaskState task={t} />
            <TaskBar task={t} />
            <span className="mpanel-used num">{progressLine(t)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
