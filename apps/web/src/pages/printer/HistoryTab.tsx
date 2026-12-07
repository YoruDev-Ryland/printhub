import { HistoryList } from '../../components/HistoryList';
import { usePrinter } from '../PrinterDetail';

export function HistoryTab() {
  const { printer } = usePrinter();
  return <HistoryList printerId={printer.id} />;
}
