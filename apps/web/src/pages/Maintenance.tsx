import { PageHead } from '../components/EmptyState';
import { MaintenanceList } from '../components/MaintenanceList';
import { useMaintenance } from '../lib/maintenance';

/** Every maintenance task on the printers the caller can see, soonest first. */
export function Maintenance() {
  const tasks = useMaintenance();
  return (
    <>
      <PageHead title="Maintenance" navTitle>What your printers need, soonest first.</PageHead>
      <MaintenanceList tasks={tasks} showPrinter empty="No maintenance tasks on the printers you can see." />
    </>
  );
}
