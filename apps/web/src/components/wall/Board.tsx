import { useRef, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { widgetFits, type BoardConfig, type BoardWidget } from '@printhub/shared';
import { autoGrid, boardPrinters, boardUnit, inRows, loadedSpools, useBox, useTurning, type WallPrinter } from '../../lib/boards';
import { attentionOf, clockTime } from '../../lib/fleet';
import type { LiveStatus } from '../../lib/live';
import { ClockFace, PrinterCell, Widget, longDate, useNow, widgetName, type Frame, type WidgetContext } from './widgets';

/** What the editor needs from the board it is arranging. */
export interface BoardEdit {
  selected: string | null;
  onSelect: (id: string | null) => void;
  onChange: (widget: BoardWidget) => void;
  onRemove: (id: string) => void;
  say: (message: string) => void;
}

type Corner = 'nw' | 'ne' | 'sw' | 'se';
const CORNERS: readonly Corner[] = ['nw', 'ne', 'sw', 'se'];
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

/**
 * Where a widget sits, for the stylesheet. `--cx` and `--cy` are its centre from the board's centre, -1 to 1 each
 * way: a theme can lean, shade or lift a widget by where it is without the widgets knowing.
 */
function placeStyle(w: BoardWidget, cols: number, rows: number): CSSProperties {
  return {
    gridColumn: `${w.x + 1} / span ${w.w}`,
    gridRow: `${w.y + 1} / span ${w.h}`,
    '--cx': (((w.x + w.w / 2) / cols) * 2 - 1).toFixed(3),
    '--cy': (((w.y + w.h / 2) / rows) * 2 - 1).toFixed(3),
  } as CSSProperties;
}

function Summary({ printers, now }: { printers: readonly WallPrinter[]; now: Date }) {
  const printing = printers.filter((p) => p.snapshot?.state === 'printing');
  const waiting = printers.filter((p) => attentionOf(p.snapshot)).length;
  const soonest = printing
    .filter((p) => p.snapshot!.job?.remainingS != null)
    .sort((a, b) => a.snapshot!.job!.remainingS! - b.snapshot!.job!.remainingS!)[0];
  return (
    <div className="wstrip-sum">
      <span>
        <b>{printing.length}</b> printing
      </span>
      {waiting > 0 && (
        <span className="need">
          <b>{waiting}</b> {waiting === 1 ? 'needs' : 'need'} a hand
        </span>
      )}
      {soonest && (
        <span className="wstrip-next">
          next off <b>{soonest.name}</b> at <b>{clockTime(new Date(now.getTime() + soonest.snapshot!.job!.remainingS! * 1000))}</b>
        </span>
      )}
    </div>
  );
}

/** The board with no setup: a strip of totals, every printer in a cell, and the spools about to run out. */
function AutoBoard({ name, ctx, unit }: { name: string; ctx: WidgetContext; unit: number }) {
  const body = useRef<HTMLDivElement>(null);
  const box = useBox(body);
  const count = ctx.printers.length;
  const measured = box.width > 0 && box.height > 0;
  const grid = measured ? autoGrid(count, box.width, box.height, unit) : { cols: Math.max(1, Math.ceil(Math.sqrt(count))), rows: 1, perPage: Math.max(1, count) };
  const pages = Math.max(1, Math.ceil(count / grid.perPage));
  // a page of printers holds more than a page of a list, so it stays up twice as long
  const page = useTurning(pages, ctx.config.pageSeconds * 2);
  const shown = ctx.printers.slice(page * grid.perPage, (page + 1) * grid.perPage);
  const low = loadedSpools(ctx.printers).filter((s) => s.low);
  return (
    <div className="wauto">
      <header className="wstrip">
        <div className="wstrip-name">{name}</div>
        <Summary printers={ctx.printers} now={ctx.now} />
        <time className="wstrip-clock" dateTime={ctx.now.toISOString()}>
          <ClockFace at={ctx.now} />
          <span>{longDate(ctx.now)}</span>
        </time>
      </header>
      <div className="wauto-body" ref={body}>
        {count === 0 ? (
          <p className="wauto-none">
            No printers on this board
            <small>{ctx.all.length === 0 ? 'No printer is shared with you yet.' : 'Its filter leaves none out of the printers you can see.'}</small>
          </p>
        ) : (
          inRows(shown, grid.cols).map((row, y, all) => (
            <div className="wauto-row" key={row[0]!.id}>
              {row.map((p, x) => (
                <PrinterCell
                  key={p.id}
                  printer={p}
                  now={ctx.now}
                  frame={{
                    style: {
                      '--cx': (((x + 0.5) / row.length) * 2 - 1).toFixed(3),
                      '--cy': (((y + 0.5) / all.length) * 2 - 1).toFixed(3),
                    } as CSSProperties,
                  }}
                />
              ))}
            </div>
          ))
        )}
      </div>
      {(low.length > 0 || pages > 1) && (
        <footer className="wunder">
          {low.length > 0 && <span className="wlab">Running low</span>}
          {low.slice(0, 4).map((s) => (
            <span key={s.key}>
              <u style={{ background: s.slot.colorHex ?? 'transparent' }} aria-hidden="true" />
              {s.printer} · {s.slot.material} <b>{s.left}</b>
            </span>
          ))}
          {pages > 1 && (
            <span className="wunder-page">
              Printers {page * grid.perPage + 1}–{Math.min(count, (page + 1) * grid.perPage)} of {count}
            </span>
          )}
        </footer>
      )}
    </div>
  );
}

function CustomBoard({ ctx, edit }: { ctx: WidgetContext; edit?: BoardEdit }) {
  const gridRef = useRef<HTMLDivElement>(null);
  const { cols, rows, widgets } = ctx.config;

  function drag(e: ReactPointerEvent, w: BoardWidget, corner: Corner | null) {
    if (!edit || e.button !== 0 || !gridRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    // preventDefault (no text selection while dragging) also stops the click focusing the widget, and its keys
    // (arrows, Delete) only work on the focused one
    (e.currentTarget as HTMLElement).closest<HTMLElement>('.wcell')?.focus({ preventScroll: true });
    edit.onSelect(w.id);
    const rect = gridRef.current.getBoundingClientRect();
    const cw = rect.width / cols;
    const ch = rect.height / rows;
    const others = widgets.filter((o) => o.id !== w.id);
    let last = w;
    const move = (ev: PointerEvent) => {
      const dx = Math.round((ev.clientX - e.clientX) / cw);
      const dy = Math.round((ev.clientY - e.clientY) / ch);
      const c = { ...w };
      if (!corner) {
        c.x = clamp(w.x + dx, 0, cols - w.w);
        c.y = clamp(w.y + dy, 0, rows - w.h);
      } else {
        if (corner.includes('e')) c.w = clamp(w.w + dx, 1, cols - w.x);
        if (corner.includes('s')) c.h = clamp(w.h + dy, 1, rows - w.y);
        if (corner.includes('w')) {
          c.x = clamp(w.x + dx, 0, w.x + w.w - 1);
          c.w = w.w + w.x - c.x;
        }
        if (corner.includes('n')) {
          c.y = clamp(w.y + dy, 0, w.y + w.h - 1);
          c.h = w.h + w.y - c.y;
        }
      }
      if ((c.x !== last.x || c.y !== last.y || c.w !== last.w || c.h !== last.h) && widgetFits(c, others, cols, rows)) {
        last = c;
        edit.onChange(c);
      }
    };
    const stop = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
  }

  function key(e: KeyboardEvent, w: BoardWidget) {
    if (!edit || e.target !== e.currentTarget) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      edit.onRemove(w.id);
      return;
    }
    const step: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const d = step[e.key];
    if (!d) return;
    e.preventDefault();
    const c = e.shiftKey ? { ...w, w: w.w + d[0], h: w.h + d[1] } : { ...w, x: w.x + d[0], y: w.y + d[1] };
    if (widgetFits(c, widgets, cols, rows)) {
      edit.onChange(c);
      edit.say(e.shiftKey ? `${c.w} wide, ${c.h} tall` : `Column ${c.x + 1}, row ${c.y + 1}`);
    } else edit.say(e.shiftKey ? 'It can’t be that size here' : 'No room that way');
  }

  return (
    <div
      className="wgrid"
      ref={gridRef}
      style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`, '--cols': cols, '--rows': rows } as CSSProperties}
      onPointerDown={edit ? (e) => e.target === e.currentTarget && edit.onSelect(null) : undefined}
    >
      {widgets.length === 0 && <p className="wgrid-none">{edit ? 'Add a widget from the list on the left' : 'This board has no widgets yet'}</p>}
      {widgets.map((w) => {
        const frame: Frame = { style: placeStyle(w, cols, rows) };
        if (edit) {
          const on = edit.selected === w.id;
          const name = widgetName(w, ctx.all);
          frame.attrs = {
            tabIndex: 0,
            role: 'group',
            'aria-roledescription': 'widget',
            'aria-label': `${name}, column ${w.x + 1}, row ${w.y + 1}, ${w.w} wide, ${w.h} tall`,
            'data-selected': on ? 'true' : undefined,
            onPointerDown: (e) => drag(e, w, null),
            onFocus: () => edit.onSelect(w.id),
            onKeyDown: (e) => key(e, w),
          };
          frame.chrome = on ? (
            <>
              <span className="wdims">
                {w.w} × {w.h} · {name}
              </span>
              {CORNERS.map((c) => (
                <i key={c} className={`wknob wknob-${c}`} onPointerDown={(e) => drag(e, w, c)} aria-hidden="true" />
              ))}
            </>
          ) : undefined;
        }
        return <Widget key={w.id} widget={w} ctx={ctx} frame={frame} />;
      })}
    </div>
  );
}

const STALE: Record<Exclude<LiveStatus, 'open'>, string> = {
  connecting: 'Connecting',
  reconnecting: 'Connection lost · reconnecting',
  unreachable: 'No live connection',
};

/**
 * A board, filling whatever box it is given and never scrolling. Sizes inside it are in board units (the font size
 * set here), so the same board reads the same on a monitor of any size; what each widget shows follows the room it
 * has. The look is the theme's alone: this only says what is where.
 */
export function Board({
  name,
  config,
  printers: all,
  status,
  edit,
}: {
  name: string;
  config: BoardConfig;
  printers: readonly WallPrinter[];
  status: LiveStatus;
  edit?: BoardEdit;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const box = useBox(ref);
  const now = useNow();
  const unit = boardUnit(box.width || 1920, box.height || 1080);
  const ctx: WidgetContext = { printers: boardPrinters(config, all), all, config, now };
  return (
    <div className="wboard" ref={ref} data-theme={config.theme} data-layout={config.layout} data-editing={edit ? 'true' : undefined} style={{ fontSize: `${unit}px`, '--u': `${unit}px` } as CSSProperties}>
      {config.layout === 'auto' ? <AutoBoard name={name} ctx={ctx} unit={unit} /> : <CustomBoard ctx={ctx} edit={edit} />}
      {status !== 'open' && (
        <p className="wstale" role="status">
          {STALE[status]}
        </p>
      )}
    </div>
  );
}
