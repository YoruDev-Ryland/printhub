import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ToggleGroup } from 'radix-ui';
import type { Axis, Motion } from '@printhub/shared';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { endpoints, type PrinterCommand } from '../../lib/api';

/** How far one press moves an axis, in millimetres. */
export const JOG_STEPS = [0.1, 1, 10, 50] as const;
const AXES: readonly Axis[] = ['x', 'y', 'z'];

const Arrow = ({ turn }: { turn: number }) => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ transform: `rotate(${turn}deg)` }}>
    <path d="M8 12.5v-9M4 7l4-4 4 4" />
  </svg>
);

/**
 * Homing and moving the toolhead by hand. An axis moves only once it is homed, and nothing moves while a print
 * runs: the panel stays to show which axes are homed, with its buttons off.
 */
export function MotionPanel({ printerId, motion, enabled }: { printerId: string; motion: Motion; enabled: boolean }) {
  const [step, setStep] = useState<number>(10);
  const [askOff, setAskOff] = useState(false);
  const cmd = useMutation({ mutationFn: (c: PrinterCommand) => endpoints.command(printerId, c) });
  const busy = cmd.isPending;

  const jog = (axis: Axis, sign: 1 | -1, label: string, turn: number) => {
    const homed = motion.homed[axis];
    return (
      <button
        type="button"
        className={`btn jog-btn jog-${axis}${sign > 0 ? 'p' : 'n'}`}
        aria-label={`${label}, ${step} mm`}
        title={homed ? `${axis.toUpperCase()} ${sign > 0 ? '+' : '−'}${step} mm` : `Home ${axis.toUpperCase()} first`}
        disabled={!enabled || !homed || busy}
        onClick={() => cmd.mutate({ kind: 'jog', axis, mm: sign * step })}
      >
        <Arrow turn={turn} />
      </button>
    );
  };

  return (
    <section className="panel panel-pad" aria-label="Motion">
      <h2 className="pd-h2">Motion</h2>
      <dl className="jog-pos num">
        {AXES.map((a, i) => (
          <div key={a} className={motion.homed[a] && motion.position ? undefined : 'jog-unhomed'}>
            <dt>{a.toUpperCase()}</dt>
            <dd>{motion.homed[a] ? (motion.position ? motion.position[i]!.toFixed(a === 'z' ? 2 : 1) : 'homed') : 'not homed'}</dd>
          </div>
        ))}
      </dl>

      {enabled ? (
        <>
          <div className="jog">
            <div className="jog-pad" role="group" aria-label="Move across the bed">
              {jog('y', 1, 'Move back', 0)}
              {jog('x', -1, 'Move left', -90)}
              <button
                type="button"
                className="btn jog-btn jog-home"
                disabled={busy}
                title="Home X and Y"
                aria-label="Home X and Y"
                onClick={() => cmd.mutate({ kind: 'home', axes: ['x', 'y'] })}
              >
                XY
              </button>
              {jog('x', 1, 'Move right', 90)}
              {jog('y', -1, 'Move forward', 180)}
            </div>
            <div className="jog-z" role="group" aria-label="Move up and down">
              {jog('z', 1, 'Raise the nozzle from the bed', 0)}
              <span className="jog-zlabel">Z</span>
              {jog('z', -1, 'Lower the nozzle to the bed', 180)}
            </div>
          </div>

          <ToggleGroup.Root
            type="single"
            className="seg seg-wide"
            aria-label="Distance per press"
            value={String(step)}
            onValueChange={(v) => v && setStep(Number(v))}
          >
            {JOG_STEPS.map((s) => (
              <ToggleGroup.Item key={s} value={String(s)} className="seg-item num">
                {s} mm
              </ToggleGroup.Item>
            ))}
          </ToggleGroup.Root>

          <div className="jog-actions">
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => cmd.mutate({ kind: 'home', axes: [] })}>
              Home all
            </button>
            {AXES.map((a) => (
              <button key={a} type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => cmd.mutate({ kind: 'home', axes: [a] })}>
                Home {a.toUpperCase()}
              </button>
            ))}
            <button type="button" className="btn btn-sm btn-ghost jog-off" disabled={busy} onClick={() => setAskOff(true)}>
              Motors off
            </button>
          </div>
        </>
      ) : (
        <p className="pd-muted">The toolhead can be moved by hand here once the printer is idle.</p>
      )}

      {cmd.isError && (
        <p className="pd-ctl-err" role="alert">
          {cmd.error.message}
        </p>
      )}
      <ConfirmDialog
        open={askOff}
        onOpenChange={setAskOff}
        title="Turn the motors off?"
        description="The axes can then be pushed by hand, and on some printers the bed or toolhead drops under its own weight. Every axis needs homing again afterwards."
        confirmLabel="Turn them off"
        onConfirm={() => {
          cmd.mutate({ kind: 'motorsOff' });
          setAskOff(false);
        }}
      />
    </section>
  );
}
