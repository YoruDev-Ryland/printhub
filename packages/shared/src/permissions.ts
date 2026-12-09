export type Role = 'viewer' | 'operator' | 'owner';

export type Permission =
  | 'view' // status, camera, history
  | 'print' // upload & start / enqueue
  | 'confirmBedClear'
  | 'cancelOwnJob' // pause/cancel own jobs
  | 'cancelAnyJob'
  | 'control' // temps, fan, speed, light, macros, leaving a part out
  | 'console' // read the printer's console and send it any G-code
  | 'approveJobs'
  | 'manage' // settings, maintenance, access, secrets
  | 'estop';

export interface PrinterGrant {
  role: Role | null;
  estop: boolean;
}

const ROLE_PERMISSIONS: Record<Role, ReadonlySet<Permission>> = {
  viewer: new Set<Permission>(['view']),
  operator: new Set<Permission>(['view', 'print', 'confirmBedClear', 'cancelOwnJob']),
  owner: new Set<Permission>([
    'view',
    'print',
    'confirmBedClear',
    'cancelOwnJob',
    'cancelAnyJob',
    'control',
    'console',
    'approveJobs',
    'manage',
    'estop',
  ]),
};

export function can(grant: PrinterGrant, permission: Permission): boolean {
  if (grant.role === null) return false;
  if (permission === 'estop' && grant.estop) return true;
  return ROLE_PERMISSIONS[grant.role].has(permission);
}
