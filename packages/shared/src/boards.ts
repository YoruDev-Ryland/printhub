import { z } from 'zod';

/** What a board can show. */
export const WIDGET_KINDS = ['printer', 'camera', 'next', 'attention', 'filament', 'queue', 'today', 'maintenance', 'clock'] as const;
export type WidgetKind = (typeof WIDGET_KINDS)[number];

/** Widget kinds that are about one printer. A camera with no printer takes turns between the printing ones. */
export const PRINTER_WIDGETS: ReadonlySet<WidgetKind> = new Set(['printer', 'camera']);

/**
 * How a board is drawn. A theme changes only the look (surfaces, edges, depth); what each widget says and where it
 * sits are the same in every theme, so a new one is a stylesheet, not new widgets.
 */
export const WALL_THEMES = ['ruled', 'glass'] as const;
export type WallTheme = (typeof WALL_THEMES)[number];

export const BOARD_MAX_COLS = 32;
export const BOARD_MAX_ROWS = 32;
export const BOARD_MAX_WIDGETS = 64;
export const BOARDS_PER_USER = 20;

export const BoardWidgetSchema = z.object({
  id: z.string().min(1).max(40),
  kind: z.enum(WIDGET_KINDS),
  /** Top-left cell, counted from 0, and the size in cells. */
  x: z.number().int().min(0).max(BOARD_MAX_COLS - 1),
  y: z.number().int().min(0).max(BOARD_MAX_ROWS - 1),
  w: z.number().int().min(1).max(BOARD_MAX_COLS),
  h: z.number().int().min(1).max(BOARD_MAX_ROWS),
  printerId: z.string().min(1).max(64).optional(),
});
export type BoardWidget = z.infer<typeof BoardWidgetSchema>;

const overlaps = (a: BoardWidget, b: BoardWidget): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Whether `w` lies inside a grid of this size and on no other widget. */
export function widgetFits(w: BoardWidget, others: readonly BoardWidget[], cols: number, rows: number): boolean {
  if (w.x < 0 || w.y < 0 || w.w < 1 || w.h < 1 || w.x + w.w > cols || w.y + w.h > rows) return false;
  return !others.some((o) => o.id !== w.id && overlaps(w, o));
}

export const BoardConfigSchema = z
  .object({
    /** Which printers the board is about: every one the viewer can see, the ones they own, or a picked set. */
    printers: z.object({ mode: z.enum(['all', 'mine', 'chosen']), ids: z.array(z.string().min(1).max(64)).max(200) }),
    /** 'auto' divides the screen between the printers by itself; 'custom' shows `widgets` on the grid. */
    layout: z.enum(['auto', 'custom']),
    cols: z.number().int().min(2).max(BOARD_MAX_COLS),
    rows: z.number().int().min(2).max(BOARD_MAX_ROWS),
    widgets: z.array(BoardWidgetSchema).max(BOARD_MAX_WIDGETS),
    /** Seconds a list that does not fit shows each of its pages. */
    pageSeconds: z.number().int().min(3).max(120),
    /** Seconds a camera that takes turns stays on one printer. */
    cameraSeconds: z.number().int().min(5).max(600),
    /** Seconds until the next board takes the screen; 0 keeps this one. */
    rotateSeconds: z.number().int().min(0).max(3600),
    /** Absent from boards saved before themes; they keep the first one. */
    theme: z.enum(WALL_THEMES).default('ruled'),
  })
  .superRefine((c, ctx) => {
    const ids = new Set<string>();
    c.widgets.forEach((w, i) => {
      if (ids.has(w.id)) ctx.addIssue({ code: 'custom', message: 'Two widgets share an id', path: ['widgets', i, 'id'] });
      ids.add(w.id);
      if (!widgetFits(w, c.widgets.slice(0, i), c.cols, c.rows)) {
        ctx.addIssue({ code: 'custom', message: 'A widget lies outside the grid or on another widget', path: ['widgets', i] });
      }
    });
  });
export type BoardConfig = z.infer<typeof BoardConfigSchema>;

export const BoardInputSchema = z.object({ name: z.string().trim().min(1, 'Give the board a name').max(60), config: BoardConfigSchema });
export type BoardInput = z.infer<typeof BoardInputSchema>;

export interface BoardView extends BoardInput {
  id: string;
  updatedAt: number;
}

/**
 * The grid that suits a screen of this shape: six cells along its short side, and as many along the long side as
 * keep a cell a little taller than wide (8:9). A 16:9 monitor gets 12 by 6, an ultrawide 16 by 6, a square 7 by 6.
 */
export function gridFor(width: number, height: number): { cols: number; rows: number } {
  const aspect = width > 0 && height > 0 ? width / height : 16 / 9;
  const SHORT = 6;
  const clamp = (n: number, max: number) => Math.max(SHORT, Math.min(max, Math.round(n)));
  return aspect >= 1
    ? { cols: clamp(SHORT * aspect * (9 / 8), BOARD_MAX_COLS), rows: SHORT }
    : { cols: SHORT, rows: clamp((SHORT / aspect) * (8 / 9), BOARD_MAX_ROWS) };
}

export const DEFAULT_BOARD_CONFIG: BoardConfig = {
  printers: { mode: 'all', ids: [] },
  layout: 'auto',
  cols: 12,
  rows: 6,
  widgets: [],
  pageSeconds: 8,
  cameraSeconds: 10,
  rotateSeconds: 0,
  theme: 'ruled',
};
