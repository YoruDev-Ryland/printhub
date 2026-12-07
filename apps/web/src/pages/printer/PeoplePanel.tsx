import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import type { Role } from '@printhub/shared';
import { initials } from '../../lib/people';
import { endpoints } from '../../lib/api';
import { queryKeys, useCurrentUser } from '../../lib/session';

const ROLE_LABEL: Record<Role, string> = { viewer: 'Viewer', operator: 'Operator', owner: 'Owner' };

/** Who can use this printer (owners only), linking to the Access tab where it is changed. */
export function PeoplePanel({ printerId }: { printerId: string }) {
  const me = useCurrentUser();
  const access = useQuery({ queryKey: queryKeys.access(printerId), queryFn: () => endpoints.access(printerId) });
  return (
    <section className="panel panel-pad" aria-label="Who can use it">
      <h2 className="pd-h2">
        Who can use it
        <Link to={`/printers/${encodeURIComponent(printerId)}/access`} className="pd-h2-link">
          Manage
        </Link>
      </h2>
      {access.isPending && (
        <div className="skeleton-stack" aria-busy="true" aria-label="Loading people">
          <span className="skeleton" />
        </div>
      )}
      {access.isError && <p className="pd-ctl-err">{access.error.message}</p>}
      {access.data && (
        <ul className="pd-people">
          {access.data
            .filter((g) => g.role !== null)
            .map((g) => (
              <li key={g.userId}>
                <span className="avatar avatar-sm" aria-hidden="true">
                  {initials(g.username)}
                </span>
                <span className="pd-people-name">
                  {g.username}
                  {g.userId === me.id && <span className="person-you">you</span>}
                </span>
                {g.estop && g.role !== 'owner' && <span className="pd-people-estop">+ e-stop</span>}
                <span className={`role-pill${g.role === 'owner' ? ' role-pill-owner' : ''}`}>{ROLE_LABEL[g.role!]}</span>
              </li>
            ))}
        </ul>
      )}
    </section>
  );
}
