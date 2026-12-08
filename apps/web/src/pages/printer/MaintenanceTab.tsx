import { useState } from 'react';
import { can } from '@printhub/shared';
import { MaintenanceList } from '../../components/MaintenanceList';
import { TaskDialog } from '../../components/TaskDialog';
import { usePrinterMaintenance } from '../../lib/maintenance';
import { usePrinter } from '../PrinterDetail';
import { HotendsPanel } from './HotendsPanel';

/**
 * The Maintenance tab of a printer page: its tasks, soonest first (the owner adds, edits and marks them done), then
 * its hotends' runtimes when the printer reports them.
 */
export function MaintenanceTab() {
  const { printer } = usePrinter();
  const tasks = usePrinterMaintenance(printer.id);
  const manage = can(printer.grant, 'manage');
  const [adding, setAdding] = useState(false);
  return (
    <>
      <div className="tab-head tab-head-row">
        <h2 className="tab-title">Maintenance</h2>
        {manage && (
          <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}>
            Add task
          </button>
        )}
      </div>
      <MaintenanceList
        tasks={tasks}
        empty={manage ? 'No maintenance tasks yet. Add one to get reminders.' : 'No maintenance tasks for this printer.'}
      />
      <HotendsPanel />
      {manage && <TaskDialog open={adding} onOpenChange={setAdding} printerId={printer.id} />}
    </>
  );
}
