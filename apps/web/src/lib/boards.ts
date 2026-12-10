import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import {
  DEFAULT_BOARD_CONFIG,
  widgetFits,
  type BoardConfig,
  type BoardInput,
  type BoardView,
  type BoardWidget,
  type FilamentSlot,
  type PrinterSnapshot,
  type PrinterSummary,
  type StatsView,
  type WallTheme,
  type WidgetKind,
} from '@printhub/shared';
import { ApiError, api } from './api';
import { groupSlots, slotLabel } from './filament';

export type WallPrinter = PrinterSummary & { snapshot: PrinterSnapshot | null };

export const boardKeys = { all: ['boards'] as const, today: ['boards', 'today'] as const };

const enc = encodeURIComponent;

export function useBoards(): UseQueryResult<BoardView[], ApiError> {
  return useQuery({ queryKey: boardKeys.all, queryFn: () => api<BoardView[]>('/api/boards') });
}

export function useBoardActions() {
  const queryClient = useQueryClient();
  const put = (view: BoardView) =>
    queryClient.setQueryData<BoardView[]>(boardKeys.all, (list) =>
      list?.some((b) => b.id === view.id) ? list.map((b) => (b.id === view.id ? view : b)) : [...(list ?? []), view],
    );
  return {
    create: useMutation<BoardView, ApiError, BoardInput>({
      mutationFn: (body) => api('/api/boards', { method: 'POST', body }),
      onSuccess: put,
    }),
    save: useMutation<BoardView, ApiError, { id: string } & BoardInput>({
      mutationFn: ({ id, ...body }) => api(`/api/boards/${enc(id)}`, { method: 'PUT', body }),
      onSuccess: put,
    }),
    remove: useMutation<null, ApiError, string>({
      mutationFn: (id) => api(`/api/boards/${enc(id)}`, { method: 'DELETE' }),
      onSuccess: (_d, id) => void queryClient.setQueryData<BoardView[]>(boardKeys.all, (list) => list?.filter((b) => b.id !== id)),
    }),
  };
}

/** The board shown to someone who has not saved one: every printer, divided up automatically. */
export const UNSAVED_BOARD: BoardView = { id: '', name: 'Wall', config: DEFAULT_BOARD_CONFIG, updatedAt: 0 };

const LAST_KEY = 'printhub.wallBoard';
export function lastBoardId(): string | null {
  try {
    return localStorage.getItem(LAST_KEY);
  } catch {
    return null;
  }
}
export function rememberBoard(id: string): void {
  try {
    localStorage.setItem(LAST_KEY, id);
  } catch {
    // private mode: the first board opens next time
  }
}

/** The printers a board is about. "Mine" are the ones the viewer owns. */
export function boardPrinters<T extends PrinterSummary>(config: Pick<BoardConfig, 'printers'>, printers: readonly T[]): T[] {
  const { mode, ids } = config.printers;
  if (mode === 'mine') return printers.filter((p) => p.grant.role === 'owner');
  if (mode === 'chosen') return printers.filter((p) => ids.includes(p.id));
  return [...printers];
}

/* ---------- the automatic layout ---------- */

/** The smallest cell the automatic board draws, in board units (see {@link boardUnit}). */
export const AUTO_MIN_W = 17;
export const AUTO_MIN_H = 9.5;
/** The cell shape it aims for (width over height). */
const AUTO_ASPECT = 1.45;

/**
 * One board unit in pixels: 1/54 of the screen's short side, so 20px on a 1080p monitor. Every size on the wall is a
 * multiple of it, which is what makes a board read the same on a 4K screen, an ultrawide and a square one.
 */
export function boardUnit(width: number, height: number): number {
  return Math.max(7, Math.min(width, height) / 54);
}

/**
 * How to divide a `width` by `height` area (in pixels) between `count` printers: the rows and columns whose cells come
 * closest to a comfortable shape, and how many printers fit before the board has to turn pages.
 */
export function autoGrid(count: number, width: number, height: number, unit: number): { cols: number; rows: number; perPage: number } {
  const maxCols = Math.max(1, Math.floor(width / (AUTO_MIN_W * unit)));
  const maxRows = Math.max(1, Math.floor(height / (AUTO_MIN_H * unit)));
  const perPage = maxCols * maxRows;
  const n = Math.max(1, Math.min(count, perPage));
  let best = { cols: 1, rows: n, score: Infinity };
  for (let cols = 1; cols <= Math.min(n, maxCols); cols++) {
    const rows = Math.ceil(n / cols);
    if (rows > maxRows) continue;
    const shape = Math.abs(Math.log(width / cols / (height / rows) / AUTO_ASPECT));
    // A short last row stretches to fill, so a gap is allowed; a full grid of a slightly worse shape still wins.
    const score = shape + (0.5 * (cols * rows - n)) / n;
    if (score < best.score) best = { cols, rows, score };
  }
  if (best.score === Infinity) best = { cols: maxCols, rows: maxRows, score: 0 };
  return { cols: best.cols, rows: best.rows, perPage };
}

/** `items` cut into rows of `cols`. */
export function inRows<T>(items: readonly T[], cols: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += cols) out.push(items.slice(i, i + cols));
  return out;
}

/* ---------- laying widgets out ---------- */

export const WIDGET_INFO: Record<WidgetKind, { name: string; blurb: string; w: number; h: number }> = {
  printer: { name: 'Printer', blurb: 'one printer’s print', w: 4, h: 2 },
  camera: { name: 'Camera', blurb: 'live, with progress', w: 6, h: 4 },
  next: { name: 'Off the bed next', blurb: 'by finish time', w: 4, h: 3 },
  attention: { name: 'Needs a hand', blurb: 'stopped, beds to clear', w: 3, h: 2 },
  filament: { name: 'Filament', blurb: 'what is loaded, lowest first', w: 4, h: 2 },
  queue: { name: 'Queue', blurb: 'what is lined up', w: 4, h: 2 },
  today: { name: 'Today', blurb: 'prints, hours, grams', w: 3, h: 1 },
  maintenance: { name: 'Maintenance', blurb: 'what is due', w: 4, h: 2 },
  clock: { name: 'Clock', blurb: 'time and date', w: 2, h: 1 },
};

/** The first place, reading across then down, where a `w` by `h` widget fits. */
export function freeSpot(widgets: readonly BoardWidget[], w: number, h: number, cols: number, rows: number): { x: number; y: number } | null {
  for (let y = 0; y + h <= rows; y++) {
    for (let x = 0; x + w <= cols; x++) {
      if (widgetFits({ id: '', kind: 'clock', x, y, w, h }, widgets, cols, rows)) return { x, y };
    }
  }
  return null;
}

/** A spot for a widget that wants `w` by `h`, made smaller (never under 1 by 1) until it fits; null on a full board. */
export function squeezeIn(
  widgets: readonly BoardWidget[],
  w: number,
  h: number,
  cols: number,
  rows: number,
): { x: number; y: number; w: number; h: number } | null {
  const sizes: { w: number; h: number }[] = [];
  for (let cw = Math.min(w, cols); cw >= 1; cw--) for (let ch = Math.min(h, rows); ch >= 1; ch--) sizes.push({ w: cw, h: ch });
  // the biggest that fits; between two as big, the one nearer the shape asked for
  const shape = (z: { w: number; h: number }) => Math.abs(Math.log(z.w / z.h / (w / h)));
  sizes.sort((a, b) => b.w * b.h - a.w * a.h || shape(a) - shape(b));
  for (const size of sizes) {
    const at = freeSpot(widgets, size.w, size.h, cols, rows);
    if (at) return { ...at, ...size };
  }
  return null;
}

export function newWidgetId(widgets: readonly BoardWidget[]): string {
  const taken = new Set(widgets.map((w) => w.id));
  for (let i = 1; ; i++) if (!taken.has(`w${i}`)) return `w${i}`;
}

/** `widgets` plus a new one of this kind at its usual size where it fits; null when the board is full. */
export function addWidget(
  widgets: readonly BoardWidget[],
  kind: WidgetKind,
  cols: number,
  rows: number,
  printerId?: string,
): BoardWidget[] | null {
  const info = WIDGET_INFO[kind];
  const at = squeezeIn(widgets, info.w, info.h, cols, rows);
  if (!at) return null;
  return [...widgets, { id: newWidgetId(widgets), kind, ...at, ...(printerId ? { printerId } : {}) }];
}

/**
 * The same layout on a grid of another shape: every widget keeps its share of the screen as nearly as whole cells
 * allow. One that would now overlap a neighbour moves to the nearest free place, smaller if it must; it is dropped
 * only when the board has no cell left.
 */
export function refit(widgets: readonly BoardWidget[], from: { cols: number; rows: number }, to: { cols: number; rows: number }): BoardWidget[] {
  const sx = to.cols / from.cols;
  const sy = to.rows / from.rows;
  const out: BoardWidget[] = [];
  // biggest first: the widgets that say the most keep their place
  for (const w of [...widgets].sort((a, b) => b.w * b.h - a.w * a.h)) {
    const x0 = Math.min(to.cols - 1, Math.round(w.x * sx));
    const y0 = Math.min(to.rows - 1, Math.round(w.y * sy));
    const scaled = {
      ...w,
      x: x0,
      y: y0,
      w: Math.max(1, Math.min(to.cols - x0, Math.round((w.x + w.w) * sx) - x0)),
      h: Math.max(1, Math.min(to.rows - y0, Math.round((w.y + w.h) * sy) - y0)),
    };
    if (widgetFits(scaled, out, to.cols, to.rows)) {
      out.push(scaled);
      continue;
    }
    const at = squeezeIn(out, scaled.w, scaled.h, to.cols, to.rows);
    if (at) out.push({ ...w, ...at });
  }
  const order = new Map(widgets.map((w, i) => [w.id, i]));
  return out.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
}

/** A first layout for a board switched from automatic: drawn for 12 by 6 and fitted to the grid in use. */
export function starterWidgets(cols: number, rows: number, printers: readonly WallPrinter[]): BoardWidget[] {
  const hasCamera = printers.some((p) => (p.snapshot?.capabilities.cameras.length ?? 0) > 0);
  const base: BoardWidget[] = [
    hasCamera ? { id: 'w1', kind: 'camera', x: 0, y: 0, w: 6, h: 4 } : { id: 'w1', kind: 'attention', x: 0, y: 0, w: 6, h: 4 },
    { id: 'w2', kind: 'next', x: 6, y: 0, w: 4, h: 4 },
    { id: 'w3', kind: 'clock', x: 10, y: 0, w: 2, h: 1 },
    hasCamera ? { id: 'w4', kind: 'attention', x: 10, y: 1, w: 2, h: 2 } : { id: 'w4', kind: 'queue', x: 10, y: 1, w: 2, h: 2 },
    { id: 'w5', kind: 'today', x: 10, y: 3, w: 2, h: 1 },
    ...printers.slice(0, 4).map((p, i): BoardWidget => ({ id: `w${6 + i}`, kind: 'printer', x: i * 2, y: 4, w: 2, h: 2, printerId: p.id })),
  ];
  const used = Math.min(4, printers.length) * 2;
  base.push({ id: 'w10', kind: 'filament', x: used, y: 4, w: 12 - used, h: 2 });
  return refit(base, { cols: 12, rows: 6 }, { cols, rows });
}

export const THEME_INFO: Record<WallTheme, { name: string; blurb: string }> = {
  ruled: { name: 'Ruled', blurb: 'One dark field divided by hairlines, like a departures board.' },
  glass: { name: 'Glass', blurb: 'Floating glass panels, each turned a little towards the middle of the screen. They lie flat while you arrange them.' },
};

/** Screen shapes the editor offers; the grid for each comes from `gridFor`. */
export const SCREEN_SHAPES: { id: string; label: string; width: number; height: number }[] = [
  { id: '16:9', label: 'Widescreen 16:9', width: 16, height: 9 },
  { id: '21:9', label: 'Ultrawide 21:9', width: 21, height: 9 },
  { id: '32:9', label: 'Super ultrawide 32:9', width: 32, height: 9 },
  { id: '4:3', label: 'Classic 4:3', width: 4, height: 3 },
  { id: '1:1', label: 'Square', width: 1, height: 1 },
  { id: '9:16', label: 'Upright 9:16', width: 9, height: 16 },
];

/* ---------- what the widgets say ---------- */

export interface LoadedSpool {
  key: string;
  printer: string;
  where: string;
  slot: FilamentSlot;
  /** "6%" or "84 g"; "—" when the printer does not say. */
  left: string;
  low: boolean;
}

export const LOW_PCT = 15;

/** Every loaded spool on these printers, the emptiest first; spools of unknown level come last. */
export function loadedSpools(printers: readonly WallPrinter[]): LoadedSpool[] {
  const out: LoadedSpool[] = [];
  for (const p of printers) {
    const snap = p.snapshot;
    if (!snap || snap.state === 'offline') continue;
    for (const g of groupSlots(snap.slots)) {
      g.slots.forEach((slot, i) => {
        if (slot.material === null) return;
        const pct = slot.remainingPct;
        const left = slot.remainingG != null ? `${Math.round(slot.remainingG)} g` : pct !== null ? `${Math.round(pct)}%` : '—';
        out.push({ key: `${p.id}/${slot.id}`, printer: p.name, where: `${g.name} · ${slotLabel(slot, i)}`, slot, left, low: pct !== null && pct <= LOW_PCT });
      });
    }
  }
  return out.sort((a, b) => (a.slot.remainingPct ?? 101) - (b.slot.remainingPct ?? 101));
}

/** Today's prints so far, in the browser's local day. */
export function useToday(): UseQueryResult<StatsView, ApiError> {
  return useQuery({
    queryKey: boardKeys.today,
    queryFn: () => {
      const now = new Date();
      const from = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const to = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
      return api<StatsView>(`/api/stats?from=${from}&to=${to}`);
    },
    refetchInterval: 5 * 60_000,
  });
}

/* ---------- measuring and paging ---------- */

/** The element's size in pixels, kept current. Zero by zero until it is measured. */
export function useBox(ref: RefObject<HTMLElement | null>): { width: number; height: number } {
  const [box, setBox] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setBox((b) => (b.width === el.clientWidth && b.height === el.clientHeight ? b : { width: el.clientWidth, height: el.clientHeight }));
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return box;
}

/** Which page of `pages` is up; it moves on every `seconds` and wraps. */
export function useTurning(pages: number, seconds: number): number {
  const [page, setPage] = useState(0);
  useEffect(() => {
    if (pages <= 1) return;
    const t = setInterval(() => setPage((p) => p + 1), seconds * 1000);
    return () => clearInterval(t);
  }, [pages, seconds]);
  return pages > 0 ? page % pages : 0;
}

/**
 * A list in a box that cannot scroll: as many rows as fit (each `rowEm` tall), and the rest on further pages that
 * take turns. Unmeasured (zero height) it shows everything.
 */
export function usePaged<T>(items: readonly T[], rowEm: number, seconds: number) {
  const ref = useRef<HTMLDivElement>(null);
  const box = useBox(ref);
  let per = items.length;
  if (box.height > 0 && ref.current) {
    const em = parseFloat(getComputedStyle(ref.current).fontSize) || 16;
    per = Math.max(1, Math.floor((box.height + 1) / (rowEm * em)));
  }
  const pages = Math.max(1, Math.ceil(items.length / Math.max(1, per)));
  const page = useTurning(pages, seconds);
  return { ref, shown: items.slice(page * per, page * per + per), page, pages };
}
