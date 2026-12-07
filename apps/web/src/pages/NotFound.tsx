import { Link } from 'react-router';
import { EmptyState, PageHead } from '../components/EmptyState';

export function NotFound() {
  return (
    <>
      <PageHead title="Page not found" />
      <EmptyState
        title="There’s nothing at this address"
        action={
          <Link to="/printers" className="btn">
            Back to Printers
          </Link>
        }
      >
        The link may be old, or the page may have moved.
      </EmptyState>
    </>
  );
}
