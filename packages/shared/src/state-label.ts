import type { PrinterSnapshot } from './printer-model.js';

/** The word the UI shows for a printer's state: "Printing", "Ready" (idle, bed clear), "Idle" … */
export function stateLabel(s: Pick<PrinterSnapshot, 'state' | 'bedClear'>): string {
  switch (s.state) {
    case 'printing':
      return 'Printing';
    case 'paused':
      return 'Paused';
    case 'error':
      return 'Error';
    case 'finished':
      return 'Finished';
    case 'idle':
      return s.bedClear ? 'Ready' : 'Idle';
    case 'offline':
      return 'Offline';
  }
}
