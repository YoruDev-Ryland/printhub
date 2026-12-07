import { HistoryList } from '../components/HistoryList';
import { PageHead } from '../components/EmptyState';

export function History() {
  return (
    <>
      <PageHead title="History" navTitle>Every print on the printers you can see.</PageHead>
      <HistoryList />
    </>
  );
}
