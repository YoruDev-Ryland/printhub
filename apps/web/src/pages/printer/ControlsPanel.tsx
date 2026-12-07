import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Switch, ToggleGroup } from 'radix-ui';
import type { Fan, PrinterSnapshot, PrinterSummary } from '@printhub/shared';
import { endpoints, type PrinterCommand } from '../../lib/api';
import { offlineCopy, sentence } from '../../lib/fleet';

/** Heater targets accepted by the hub (DriverCommandSchema). */
const TEMP_MIN = 0;
const TEMP_MAX = 500;
export const SPEED_MIN = 10;
export const SPEED_MAX = 300;
/** Bambu's four speed levels and the percentage each one sends (speedProfiles capability). */
export const SPEED_LEVELS = [
  { label: 'Silent', pct: 50 },
  { label: 'Standard', pct: 100 },
  { label: 'Sport', pct: 124 },
  { label: 'Ludicrous', pct: 166 },
] as const;
/** Fan sliders send once the hand rests, not on every pixel. */
const FAN_DEBOUNCE_MS = 350;

function useCommand(printerId: string) {
  return useMutation({ mutationFn: (cmd: PrinterCommand) => endpoints.command(printerId, cmd) });
}

function RowError({ error }: { error: Error | null }) {
  return error ? (
    <p className="pd-ctl-err" role="alert">
      {error.message}
    </p>
  ) : null;
}

/** A number with Set (or Enter). Out-of-range values are marked invalid and can't be sent. */
function NumberRow({
  printerId,
  label,
  name,
  hint,
  unit,
  min,
  max,
  value,
  toCommand,
}: {
  printerId: string;
  /** Accessible name of the input, e.g. "T0 target". */
  label: string;
  /** What the row shows, e.g. "T0". */
  name: string;
  /** Live reading next to the name, e.g. "202°". */
  hint?: string;
  unit: string;
  min: number;
  max: number;
  value: number | null;
  toCommand: (n: number) => PrinterCommand;
}) {
  const id = useId();
  const cmd = useCommand(printerId);
  const [draft, setDraft] = useState<string | null>(null);
  // The printer reported a new setting: show it instead of what was typed.
  useEffect(() => setDraft(null), [value]);
  const shown = draft ?? (value === null ? '' : String(Math.round(value)));
  const n = Number(shown);
  const valid = shown.trim() !== '' && Number.isFinite(n) && n >= min && n <= max;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!valid || cmd.isPending) return;
    cmd.mutate(toCommand(n));
  }

  return (
    <form className="pd-ctl-row" onSubmit={submit} noValidate>
      <label htmlFor={id} className="pd-ctl-name">
        {name}
        {hint && <span className="num">{hint}</span>}
      </label>
      <span className="pd-num">
        <input
          id={id}
          className="pd-num-input num"
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          step={1}
          placeholder={unit === '°' ? 'off' : undefined}
          aria-label={label}
          aria-invalid={draft !== null && !valid}
          aria-describedby={draft !== null && !valid ? `${id}-range` : undefined}
          value={shown}
          onChange={(e) => setDraft(e.target.value)}
        />
        <span className="pd-num-unit" aria-hidden="true">
          {unit}
        </span>
      </span>
      <button type="submit" className="btn btn-sm" aria-label={`Set ${label}`} disabled={!valid || cmd.isPending} aria-busy={cmd.isPending}>
        Set
      </button>
      {draft !== null && !valid && (
        <p className="pd-ctl-err" id={`${id}-range`}>
          {min}–{max} {unit === '°' ? '°C' : unit}
        </p>
      )}
      <RowError error={cmd.error} />
    </form>
  );
}

/** Printers with speed levels: one tap sends the level's percentage. No level is marked when the speed is custom. */
function SpeedLevelsRow({ printerId, pct }: { printerId: string; pct: number | null }) {
  const cmd = useCommand(printerId);
  const current = cmd.isPending && cmd.variables?.kind === 'setSpeed' ? cmd.variables.pct : pct;
  const selected = current === null ? undefined : SPEED_LEVELS.find((l) => l.pct === Math.round(current));
  return (
    <div className="pd-ctl-row pd-ctl-levels">
      <span className="pd-ctl-name" aria-hidden="true">
        Speed
        {current !== null && <span className="num">{Math.round(current)}%</span>}
      </span>
      <ToggleGroup.Root
        type="single"
        className="seg seg-wide"
        aria-label="Speed"
        value={selected ? String(selected.pct) : ''}
        disabled={cmd.isPending}
        onValueChange={(v) => {
          // tapping the marked level again would clear it: keep it
          if (v) cmd.mutate({ kind: 'setSpeed', pct: Number(v) });
        }}
      >
        {SPEED_LEVELS.map((l) => (
          <ToggleGroup.Item key={l.pct} value={String(l.pct)} className="seg-item" title={`${l.pct}%`}>
            {l.label}
          </ToggleGroup.Item>
        ))}
      </ToggleGroup.Root>
      <RowError error={cmd.error} />
    </div>
  );
}

function FanRow({ printerId, fan }: { printerId: string; fan: Fan }) {
  const id = useId();
  const cmd = useCommand(printerId);
  const [draft, setDraft] = useState<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => setDraft(null), [fan.pct]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const shown = draft ?? Math.round(fan.pct);

  function change(pct: number) {
    setDraft(pct);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => cmd.mutate({ kind: 'setFan', fan: fan.id, pct }), FAN_DEBOUNCE_MS);
  }

  return (
    <div className="pd-ctl-row pd-ctl-fan">
      <label htmlFor={id} className="pd-ctl-name">
        {fan.label}
      </label>
      <input
        id={id}
        className="pd-range"
        type="range"
        min={0}
        max={100}
        step={1}
        value={shown}
        aria-valuetext={`${shown}%`}
        style={{ '--pct': `${shown}%` } as React.CSSProperties}
        onChange={(e) => change(Number(e.target.value))}
      />
      <output htmlFor={id} className="pd-ctl-val num">
        {shown}%
      </output>
      <RowError error={cmd.error} />
    </div>
  );
}

function LightRow({ printerId, on }: { printerId: string; on: boolean }) {
  const id = useId();
  const cmd = useCommand(printerId);
  const checked = cmd.isPending && cmd.variables?.kind === 'setLight' ? cmd.variables.on : on;
  return (
    <div className="pd-ctl-row">
      <label htmlFor={id} className="pd-ctl-name">
        Light
      </label>
      <Switch.Root
        id={id}
        className="pd-switch"
        checked={checked}
        disabled={cmd.isPending}
        onCheckedChange={(v) => cmd.mutate({ kind: 'setLight', on: v })}
      >
        <Switch.Thumb className="pd-switch-thumb" />
      </Switch.Root>
      <RowError error={cmd.error} />
    </div>
  );
}

/**
 * Heater targets, fans, speed and the light, for people with `control`, limited to what the printer can do.
 * While the printer is offline everything stays visible but disabled, with the reason.
 */
export function ControlsPanel({ printer, snapshot }: { printer: PrinterSummary; snapshot: PrinterSnapshot }) {
  const caps = snapshot.capabilities;
  const offline = snapshot.state === 'offline';
  // Read-only (a Bambu without Developer Mode): the printer takes the light switch and nothing else.
  const readOnly = caps.readOnlyReason;
  const heaters = caps.commands.setTemps && !readOnly;
  const fans = caps.commands.setFan && !readOnly ? snapshot.fans : [];
  const speed = caps.commands.setSpeed && !readOnly;
  const light = caps.light && caps.commands.setLight;
  const nothing = !heaters && fans.length === 0 && !speed && !light;
  const id = printer.id;

  let reason: string | null = null;
  if (offline) {
    const { kind, reason: why } = offlineCopy(printer, snapshot);
    reason = kind === 'agent' ? `${why}.` : kind === 'error' ? `Printer offline: ${sentence(why)}` : `Printer offline: Printhub ${why}.`;
  }

  return (
    <section className="panel panel-pad pd-ctl" aria-label="Controls">
      <h2 className="pd-h2">Controls</h2>
      {reason && <p className="pd-ctl-reason">{reason} Controls come back when it reconnects.</p>}
      {readOnly && (
        <p className="pd-ctl-reason pd-ctl-ro">
          <b>{readOnly}</b>
          <span>See Bambu Lab printers in the Printhub README.</span>
        </p>
      )}
      {nothing ? (
        // an offline printer reports no capabilities: the reason above says enough
        !offline && !readOnly && <p className="pd-muted">This printer takes no adjustments from Printhub.</p>
      ) : (
        <fieldset className="pd-ctl-set" disabled={offline}>
          <legend className="sr-only">Printer controls</legend>
          {heaters &&
            snapshot.tools.map((tool) => (
              <NumberRow
                key={`tool-${tool.index}`}
                printerId={id}
                label={`${tool.label} target`}
                name={tool.label}
                hint={`${Math.round(tool.temp.current)}°`}
                unit="°"
                min={TEMP_MIN}
                max={TEMP_MAX}
                value={tool.temp.target}
                toCommand={(celsius) => ({ kind: 'setTemp', target: { tool: tool.index }, celsius })}
              />
            ))}
          {heaters && snapshot.bed && (
            <NumberRow
              printerId={id}
              label="Bed target"
              name="Bed"
              hint={`${Math.round(snapshot.bed.current)}°`}
              unit="°"
              min={TEMP_MIN}
              max={TEMP_MAX}
              value={snapshot.bed.target}
              toCommand={(celsius) => ({ kind: 'setTemp', target: 'bed', celsius })}
            />
          )}
          {/* a chamber that only has a sensor reports no target: nothing to set */}
          {heaters && caps.chamberTemp && snapshot.chamber && snapshot.chamber.target !== null && (
            <NumberRow
              printerId={id}
              label="Chamber target"
              name="Chamber"
              hint={`${Math.round(snapshot.chamber.current)}°`}
              unit="°"
              min={TEMP_MIN}
              max={TEMP_MAX}
              value={snapshot.chamber.target}
              toCommand={(celsius) => ({ kind: 'setTemp', target: 'chamber', celsius })}
            />
          )}
          {speed && caps.speedProfiles && <SpeedLevelsRow printerId={id} pct={snapshot.speedFactorPct} />}
          {speed && !caps.speedProfiles && (
            <NumberRow
              printerId={id}
              label="Speed"
              name="Speed"
              unit="%"
              min={SPEED_MIN}
              max={SPEED_MAX}
              value={snapshot.speedFactorPct}
              toCommand={(pct) => ({ kind: 'setSpeed', pct })}
            />
          )}
          {fans.map((fan) => (
            <FanRow key={fan.id} printerId={id} fan={fan} />
          ))}
          {light && <LightRow printerId={id} on={snapshot.light ?? false} />}
        </fieldset>
      )}
    </section>
  );
}
