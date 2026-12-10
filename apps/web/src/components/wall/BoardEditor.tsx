import { useRef, useState, type FormEvent } from 'react';
import { ToggleGroup } from 'radix-ui';
import { useNavigate } from 'react-router';
import { PRINTER_WIDGETS, WALL_THEMES, WIDGET_KINDS, gridFor, type BoardConfig, type BoardView, type BoardWidget, type WidgetKind } from '@printhub/shared';
import { SCREEN_SHAPES, THEME_INFO, WIDGET_INFO, addWidget, boardPrinters, refit, starterWidgets, useBoardActions, useBox, type WallPrinter } from '../../lib/boards';
import type { LiveStatus } from '../../lib/live';
import { ConfirmDialog } from '../ConfirmDialog';
import { Field, FormError } from '../Field';
import { RichSelect } from '../RichSelect';
import { Board } from './Board';
import { widgetName } from './widgets';

const FILTERS: { id: BoardConfig['printers']['mode']; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'mine', label: 'Mine' },
  { id: 'chosen', label: 'Chosen' },
];

/** The camera widget's choice of no one printer. Not a printer id: those never start with a tilde. */
const TURNS = '~turns';

const clampInt = (raw: string, lo: number, hi: number, fallback: number): number => {
  const n = Math.round(Number(raw));
  return Number.isFinite(n) && raw.trim() !== '' ? Math.max(lo, Math.min(hi, n)) : fallback;
};

/** This monitor, as a shape to lay a board out for. */
function thisScreen(): { width: number; height: number } {
  const s = typeof window !== 'undefined' ? window.screen : undefined;
  return s && s.width > 0 && s.height > 0 ? { width: s.width, height: s.height } : { width: 1920, height: 1080 };
}

/** The biggest `aspect` box inside `box`. */
function fitInside(box: { width: number; height: number }, aspect: number): { width: number; height: number } {
  if (box.width === 0 || box.height === 0) return { width: 0, height: 0 };
  return box.width / box.height > aspect ? { width: box.height * aspect, height: box.height } : { width: box.width, height: box.width / aspect };
}

/**
 * Arranging a board, from a computer with a mouse or a keyboard. The preview is the real board with live printers,
 * drawn at the shape of the screen it is meant for: drag a widget to move it, a corner to resize it; with the keyboard,
 * arrows move the focused widget and Shift with an arrow resizes it. Nothing is stored until Save.
 */
export function BoardEditor({ board, printers, status }: { board: BoardView; printers: WallPrinter[]; status: LiveStatus }) {
  const navigate = useNavigate();
  const { create, save, remove } = useBoardActions();
  const [name, setName] = useState(board.name);
  const [config, setConfig] = useState<BoardConfig>(board.config);
  const [selected, setSelected] = useState<string | null>(null);
  const [said, setSaid] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [seconds, setSeconds] = useState({ page: String(board.config.pageSeconds), camera: String(board.config.cameraSeconds), rotate: String(board.config.rotateSeconds) });
  const stage = useRef<HTMLDivElement>(null);
  const stageBox = useBox(stage);

  const screen = thisScreen();
  const custom = config.layout === 'custom';
  const aspect = custom ? (config.cols * 8) / (config.rows * 9) : screen.width / screen.height;
  const size = fitInside(stageBox, aspect);
  const shown = boardPrinters(config, printers);
  const widget = config.widgets.find((w) => w.id === selected) ?? null;
  const patch = (p: Partial<BoardConfig>) => setConfig((c) => ({ ...c, ...p }));
  const setWidgets = (widgets: BoardWidget[]) => patch({ widgets });
  const back = board.id ? `/wall/${encodeURIComponent(board.id)}` : '/wall';

  const shapes = [
    { id: 'this', label: `This screen · ${screen.width} × ${screen.height}`, ...screen },
    ...SCREEN_SHAPES,
  ].map((s) => ({ ...s, grid: gridFor(s.width, s.height) }));
  const shape = shapes.find((s) => s.grid.cols === config.cols && s.grid.rows === config.rows);

  function setLayout(layout: BoardConfig['layout']) {
    if (layout === config.layout) return;
    if (layout === 'custom' && config.widgets.length === 0) {
      const grid = gridFor(screen.width, screen.height);
      patch({ layout, ...grid, widgets: starterWidgets(grid.cols, grid.rows, shown) });
    } else patch({ layout });
    setSelected(null);
  }

  function reshape(id: string) {
    const to = shapes.find((s) => s.id === id)?.grid;
    if (!to) return;
    const widgets = refit(config.widgets, config, to);
    const lost = config.widgets.length - widgets.length;
    patch({ ...to, widgets });
    setNote(lost > 0 ? `${lost} ${lost === 1 ? 'widget' : 'widgets'} did not fit this shape and ${lost === 1 ? 'was' : 'were'} left off.` : null);
  }

  function add(kind: WidgetKind) {
    const printerId = kind === 'printer' ? (shown.find((p) => !config.widgets.some((w) => w.kind === 'printer' && w.printerId === p.id)) ?? shown[0])?.id : undefined;
    const widgets = addWidget(config.widgets, kind, config.cols, config.rows, printerId);
    if (!widgets) {
      setNote('The board is full. Make a widget smaller or remove one first.');
      return;
    }
    setNote(null);
    setWidgets(widgets);
    setSelected(widgets[widgets.length - 1]!.id);
  }

  const removeWidget = (id: string) => {
    setWidgets(config.widgets.filter((w) => w.id !== id));
    setSelected(null);
    setSaid('Widget removed');
  };

  const busy = create.isPending || save.isPending;
  const error = create.error ?? save.error;

  function submit(e: FormEvent) {
    e.preventDefault();
    const input = {
      name: name.trim(),
      config: {
        ...config,
        pageSeconds: clampInt(seconds.page, 3, 120, config.pageSeconds),
        cameraSeconds: clampInt(seconds.camera, 5, 600, config.cameraSeconds),
        rotateSeconds: clampInt(seconds.rotate, 0, 3600, config.rotateSeconds),
      },
    };
    const done = (view: BoardView) => navigate(`/wall/${encodeURIComponent(view.id)}`);
    if (board.id) save.mutate({ id: board.id, ...input }, { onSuccess: done });
    else create.mutate(input, { onSuccess: done });
  }

  return (
    <main className="wed">
      <form className="wed-side" onSubmit={submit} aria-label="Board settings">
        <div className="wed-scroll">
          <h1 className="wed-title">{board.id ? 'Arrange board' : 'New board'}</h1>
          <Field label="Name" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} required />

          <section className="wed-sec">
            <h2 className="wed-lab" id="wed-printers">
              Which printers
            </h2>
            <ToggleGroup.Root
              type="single"
              className="seg wed-seg"
              aria-labelledby="wed-printers"
              value={config.printers.mode}
              onValueChange={(v) => v && patch({ printers: { ...config.printers, mode: v as BoardConfig['printers']['mode'] } })}
            >
              {FILTERS.map((f) => (
                <ToggleGroup.Item key={f.id} value={f.id} className="seg-item">
                  {f.label}
                </ToggleGroup.Item>
              ))}
            </ToggleGroup.Root>
            {config.printers.mode === 'mine' && <p className="field-hint">The printers you own: {shown.length === 0 ? 'none yet' : shown.map((p) => p.name).join(', ')}.</p>}
            {config.printers.mode === 'chosen' && (
              <div className="wed-checks">
                {printers.map((p) => {
                  const on = config.printers.ids.includes(p.id);
                  return (
                    <label key={p.id}>
                      <input
                        type="checkbox"
                        checked={on}
                        onChange={() => patch({ printers: { mode: 'chosen', ids: on ? config.printers.ids.filter((i) => i !== p.id) : [...config.printers.ids, p.id] } })}
                      />
                      {p.name}
                    </label>
                  );
                })}
              </div>
            )}
          </section>

          <section className="wed-sec">
            <h2 className="wed-lab" id="wed-layout">
              Layout
            </h2>
            <ToggleGroup.Root type="single" className="seg wed-seg" aria-labelledby="wed-layout" value={config.layout} onValueChange={(v) => v && setLayout(v as BoardConfig['layout'])}>
              <ToggleGroup.Item value="auto" className="seg-item">
                Automatic
              </ToggleGroup.Item>
              <ToggleGroup.Item value="custom" className="seg-item">
                Laid out
              </ToggleGroup.Item>
            </ToggleGroup.Root>
            {!custom && <p className="field-hint">Printhub divides the screen between the printers by itself, whatever its shape. Choose Laid out to place widgets yourself.</p>}
          </section>

          {custom && (
            <>
              <section className="wed-sec">
                <label className="wed-lab" htmlFor="wed-shape">
                  Screen it is for
                </label>
                <RichSelect
                  id="wed-shape"
                  value={shape?.id ?? null}
                  onValueChange={reshape}
                  placeholder={`${config.cols} × ${config.rows} cells`}
                  options={shapes.map((s) => ({ value: s.id, label: s.label, aside: `${s.grid.cols} × ${s.grid.rows}` }))}
                />
                <p className="field-hint">
                  {config.cols} by {config.rows} cells. On a screen of another shape the board still fills it; the cells stretch.
                </p>
              </section>

              <section className="wed-sec">
                <h2 className="wed-lab">Add a widget</h2>
                <div className="wed-tray">
                  {WIDGET_KINDS.map((k) => (
                    <button type="button" key={k} onClick={() => add(k)}>
                      <b>{WIDGET_INFO[k].name}</b>
                      <small>{WIDGET_INFO[k].blurb}</small>
                    </button>
                  ))}
                </div>
                {note && (
                  <p className="field-hint wed-note" role="status">
                    {note}
                  </p>
                )}
              </section>

              <section className="wed-sec" aria-live="polite">
                <h2 className="wed-lab">Selected widget</h2>
                {widget ? (
                  <>
                    <p className="wed-sel">
                      <b>{widgetName(widget, printers)}</b>
                      <span>
                        {widget.w} × {widget.h} cells
                      </span>
                    </p>
                    {PRINTER_WIDGETS.has(widget.kind) && (
                      <RichSelect
                        aria-label="Printer"
                        value={widget.printerId ?? (widget.kind === 'camera' ? TURNS : null)}
                        placeholder="Pick a printer"
                        onValueChange={(v) => {
                          const { printerId: _old, ...rest } = widget;
                          setWidgets(config.widgets.map((w) => (w.id === widget.id ? (v === TURNS ? rest : { ...rest, printerId: v }) : w)));
                        }}
                        options={[
                          ...(widget.kind === 'camera' ? [{ value: TURNS, label: 'Take turns between printing printers' }] : []),
                          ...printers.map((p) => ({ value: p.id, label: p.name })),
                        ]}
                      />
                    )}
                    <button type="button" className="btn btn-sm wed-remove" onClick={() => removeWidget(widget.id)}>
                      Remove widget
                    </button>
                  </>
                ) : (
                  <p className="field-hint">Click a widget to select it. Drag it to move it, drag a corner to resize it. Arrow keys move it, Shift with an arrow resizes it, Delete removes it.</p>
                )}
              </section>
            </>
          )}

          <section className="wed-sec">
            <h2 className="wed-lab" id="wed-look">
              Look
            </h2>
            <ToggleGroup.Root type="single" className="seg wed-seg" aria-labelledby="wed-look" value={config.theme} onValueChange={(v) => v && patch({ theme: v as BoardConfig['theme'] })}>
              {WALL_THEMES.map((t) => (
                <ToggleGroup.Item key={t} value={t} className="seg-item">
                  {THEME_INFO[t].name}
                </ToggleGroup.Item>
              ))}
            </ToggleGroup.Root>
            <p className="field-hint">{THEME_INFO[config.theme].blurb}</p>
          </section>

          <section className="wed-sec wed-times">
            <h2 className="wed-lab">Timing</h2>
            <Field label="Lists turn their page every (seconds)" type="number" inputMode="numeric" min={3} max={120} value={seconds.page} onChange={(e) => setSeconds({ ...seconds, page: e.target.value })} />
            <Field label="A camera taking turns stays for (seconds)" type="number" inputMode="numeric" min={5} max={600} value={seconds.camera} onChange={(e) => setSeconds({ ...seconds, camera: e.target.value })} />
            <Field
              label="Show the next board after (seconds)"
              hint="0 keeps this board up. It only matters with more than one board."
              type="number"
              inputMode="numeric"
              min={0}
              max={3600}
              value={seconds.rotate}
              onChange={(e) => setSeconds({ ...seconds, rotate: e.target.value })}
            />
          </section>
        </div>

        <div className="wed-foot">
          {error && <FormError>{error.message}</FormError>}
          <div className="wed-acts">
            <button type="submit" className="btn btn-primary" disabled={busy || name.trim() === ''}>
              {busy ? 'Saving…' : 'Save'}
            </button>
            <button type="button" className="btn" onClick={() => navigate(back)}>
              Cancel
            </button>
            {board.id && (
              <button type="button" className="btn btn-ghost wed-del" onClick={() => setConfirmDelete(true)}>
                Delete board
              </button>
            )}
          </div>
        </div>
      </form>

      <div className="wed-stage">
        <div className="wed-fit" ref={stage}>
        {/* unmeasured (before the first layout), the preview takes the whole stage */}
        <div className="wed-screen" style={size.width > 0 ? { width: size.width, height: size.height } : { width: '100%', height: '100%' }}>
          {(
            <Board
              name={name || 'Wall'}
              config={config}
              printers={printers}
              status={status}
              edit={
                custom
                  ? {
                      selected,
                      onSelect: setSelected,
                      onChange: (w) => setConfig((c) => ({ ...c, widgets: c.widgets.map((o) => (o.id === w.id ? w : o)) })),
                      onRemove: removeWidget,
                      say: setSaid,
                    }
                  : undefined
              }
            />
          )}
        </div>
        </div>
        <p className="sr-only" role="status" aria-live="polite">
          {said}
        </p>
      </div>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete ${board.name}?`}
        description="The board and its layout are removed. Your printers and their history are not touched."
        confirmLabel="Delete board"
        error={remove.error?.message ?? null}
        onConfirm={() => remove.mutate(board.id, { onSuccess: () => navigate('/wall') })}
      />
    </main>
  );
}
