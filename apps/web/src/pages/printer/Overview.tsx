import { useEffect, useRef, useState } from 'react';
import { ToggleGroup } from 'radix-ui';
import { can, type PrinterSnapshot, type PrinterSummary } from '@printhub/shared';
import { CameraView } from '../../components/CameraView';
import { FilePickerDialog } from '../../components/FilePicker';
import { NoCameraTile } from '../../components/CameraThumb';
import { CameraOffIcon } from '../../components/Icons';
import { cameraFramePath } from '../../lib/camera';
import { offlineCopy } from '../../lib/fleet';
import { usePrinter } from '../PrinterDetail';
import { ControlsPanel } from './ControlsPanel';
import { BedLink } from './BedLink';
import { JobCard } from './JobCard';
import { BedMeshPanel } from './BedMeshPanel';
import { MotionPanel } from './MotionPanel';
import { MaintenancePanel } from './MaintenancePanel';
import { PartsPanel } from './PartsPanel';
import { PeoplePanel } from './PeoplePanel';
import { SlotsPanel } from './SlotsPanel';
import { TempChart } from './TempChart';
import { UpNext } from './UpNext';

/**
 * Why the printer is offline, for the camera area: the agent's name when it is the agent that is gone, the driver's
 * reason (e.g. a rejected access code) when it knows one.
 */
function OfflineCamera({ printer, snapshot }: { printer: PrinterSummary; snapshot: PrinterSnapshot }) {
  const { kind, reason, action } = offlineCopy(printer, snapshot);
  return (
    <div className="cam pd-cam-off">
      <CameraOffIcon size={18} />
      <b>{kind === 'unreachable' ? 'Printer offline' : reason}</b>
      <span>{kind === 'unreachable' ? 'Printhub can’t reach the printer right now. It reconnects on its own.' : action}</span>
    </div>
  );
}

function useFullscreen(target: React.RefObject<HTMLElement | null>) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const update = () => setOn(document.fullscreenElement === target.current && target.current !== null);
    document.addEventListener('fullscreenchange', update);
    return () => document.removeEventListener('fullscreenchange', update);
  }, [target]);
  const supported = typeof document !== 'undefined' && 'requestFullscreen' in Element.prototype;
  const toggle = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void target.current?.requestFullscreen?.();
  };
  return { on, supported, toggle };
}

/** The focal element: the live camera, with a switcher for several cameras, Snapshot and Fullscreen. */
function CameraPanel({ printer, snapshot }: { printer: PrinterSummary; snapshot: PrinterSnapshot | null }) {
  const cameras = snapshot?.capabilities.cameras ?? [];
  const [picked, setPicked] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const fullscreen = useFullscreen(box);

  if (!snapshot) return <span className="skeleton cam pd-camera" aria-label="Loading camera" />;
  if (snapshot.state === 'offline') {
    return (
      <div className="pd-camera">
        <OfflineCamera printer={printer} snapshot={snapshot} />
      </div>
    );
  }
  if (cameras.length === 0) {
    return (
      <div className="pd-camera">
        <NoCameraTile hint={snapshot.capabilities.cameraHint} />
      </div>
    );
  }
  const cam = cameras.find((c) => c.id === picked) ?? cameras[0]!;
  return (
    <div className={`pd-camera${fullscreen.on ? ' pd-camera-full' : ''}`} ref={box}>
      <CameraView key={cam.id} printerId={printer.id} cameraId={cam.id} label={cam.label} />
      {cameras.length > 1 && (
        <ToggleGroup.Root
          type="single"
          className="pd-camsel"
          aria-label="Camera"
          value={cam.id}
          onValueChange={(v) => {
            if (v) setPicked(v);
          }}
        >
          {cameras.map((c) => (
            <ToggleGroup.Item key={c.id} value={c.id} className="pd-camsel-item">
              {c.label}
            </ToggleGroup.Item>
          ))}
        </ToggleGroup.Root>
      )}
      <div className="pd-camtools">
        <a
          className="pd-camtool"
          href={`${cameraFramePath(printer.id, cam.id)}?t=${Date.now()}`}
          target="_blank"
          rel="noopener noreferrer"
        >
          Snapshot
        </a>
        {fullscreen.supported && (
          <button type="button" className="pd-camtool" onClick={fullscreen.toggle}>
            {fullscreen.on ? 'Exit fullscreen' : 'Fullscreen'}
          </button>
        )}
      </div>
    </div>
  );
}

/** "Print a file…": pick one of my files (or upload one), then the start-print dialog for this printer. */
function PrintAFile({ printerId }: { printerId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="btn" onClick={() => setOpen(true)}>
        Print a file…
      </button>
      <FilePickerDialog open={open} onOpenChange={setOpen} printerId={printerId} />
    </>
  );
}

/** Overview tab: camera, job and temperatures on the left; controls, filament, queue, maintenance and people on the right. */
export function Overview() {
  const { printer, snapshot } = usePrinter();
  const printAction = can(printer.grant, 'print') ? <PrintAFile key={printer.id} printerId={printer.id} /> : undefined;
  return (
    <div className="pd-grid">
      <BedLink printer={printer} snapshot={snapshot} />
      <div className="pd-col">
        {/* keyed: moving to another printer keeps this route mounted, but not its camera pick or chart history */}
        <CameraPanel key={`cam-${printer.id}`} printer={printer} snapshot={snapshot} />
        <JobCard printer={printer} snapshot={snapshot} action={printAction} />
        <TempChart key={`temps-${printer.id}`} printerId={printer.id} snapshot={snapshot} />
        {snapshot?.bedMesh && <BedMeshPanel mesh={snapshot.bedMesh} />}
      </div>
      <div className="pd-col">
        {snapshot && can(printer.grant, 'control') && (
          <ControlsPanel printer={printer} snapshot={snapshot} />
        )}
        {snapshot?.motion && can(printer.grant, 'control') && (
          <MotionPanel printerId={printer.id} motion={snapshot.motion} enabled={snapshot.capabilities.commands.jog === true} />
        )}
        {snapshot?.objects && (
          <PartsPanel
            printerId={printer.id}
            objects={snapshot.objects}
            canExclude={can(printer.grant, 'control') && snapshot.capabilities.commands.excludeObject === true}
          />
        )}
        {snapshot && (
          <SlotsPanel
            slots={snapshot.slots}
            tools={snapshot.tools}
            units={snapshot.filamentUnits}
            editSpools={can(printer.grant, 'print') ? printer.id : undefined}
          />
        )}
        {snapshot?.sensors && snapshot.sensors.length > 0 && (
          <section className="panel panel-pad" aria-label="Sensors">
            <h2 className="pd-h2">Sensors</h2>
            <dl className="pd-sensors">
              {snapshot.sensors.map((x) => (
                <div key={x.id}>
                  <dt>{x.label}</dt>
                  <dd className="num">{x.tempC.toFixed(1)} °C</dd>
                </div>
              ))}
            </dl>
          </section>
        )}
        <UpNext printerId={printer.id} />
        <MaintenancePanel printerId={printer.id} />
        {can(printer.grant, 'manage') && <PeoplePanel printerId={printer.id} />}
      </div>
    </div>
  );
}
