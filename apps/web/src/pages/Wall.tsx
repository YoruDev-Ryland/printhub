import { useEffect, useState } from 'react';
import { Link, Navigate, useMatch, useNavigate, useParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import type { BoardView } from '@printhub/shared';
import { Board } from '../components/wall/Board';
import { BoardEditor } from '../components/wall/BoardEditor';
import { FormError } from '../components/Field';
import { UNSAVED_BOARD, boardKeys, lastBoardId, rememberBoard, useBoards, type WallPrinter } from '../lib/boards';
import { usePrintersLive } from '../lib/fleet-live';
import { useLiveSnapshots, type LiveStatus } from '../lib/live';
import { maintenanceKeys } from '../lib/maintenance';
import { queueKeys } from '../lib/queue';

/** How long after the last movement the pointer and the controls go away. */
export const IDLE_MS = 3_000;

const boardPath = (b: BoardView) => (b.id ? `/wall/${encodeURIComponent(b.id)}` : '/wall');

/** True until the pointer, a key or a finger has been still for {@link IDLE_MS}. */
function useActive(): boolean {
  const [active, setActive] = useState(true);
  useEffect(() => {
    let t: ReturnType<typeof setTimeout>;
    const wake = () => {
      setActive(true);
      clearTimeout(t);
      t = setTimeout(() => setActive(false), IDLE_MS);
    };
    wake();
    const events = ['pointermove', 'pointerdown', 'keydown', 'touchstart'] as const;
    events.forEach((e) => window.addEventListener(e, wake, { passive: true }));
    return () => {
      clearTimeout(t);
      events.forEach((e) => window.removeEventListener(e, wake));
    };
  }, []);
  return active;
}

function useFullscreen(): { full: boolean; can: boolean; toggle: () => void } {
  const [full, setFull] = useState(() => document.fullscreenElement != null);
  useEffect(() => {
    const on = () => setFull(document.fullscreenElement != null);
    document.addEventListener('fullscreenchange', on);
    return () => document.removeEventListener('fullscreenchange', on);
  }, []);
  // Refused (a permissions policy, a frame): nothing happens, and the button stays as it was.
  const toggle = () => void (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen())?.catch(() => {});
  return { full, can: document.fullscreenEnabled === true, toggle };
}

/** Keeps the display from sleeping while the wall is up, where the browser allows it. */
function useAwake(): void {
  useEffect(() => {
    const locks = (navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock;
    if (!locks) return;
    let lock: { release(): Promise<void> } | null = null;
    let gone = false;
    const hold = () => {
      if (document.hidden) return;
      locks.request('screen').then(
        (l) => {
          if (gone) void l.release();
          else lock = l;
        },
        () => {}, // a low battery or a policy says no: the screen follows its own settings
      );
    };
    hold();
    // the browser drops the lock whenever the tab is hidden
    document.addEventListener('visibilitychange', hold);
    return () => {
      gone = true;
      document.removeEventListener('visibilitychange', hold);
      void lock?.release().catch(() => {});
    };
  }, []);
}

function Screen({ board, boards, printers, status }: { board: BoardView; boards: BoardView[]; printers: WallPrinter[]; status: LiveStatus }) {
  const navigate = useNavigate();
  const active = useActive();
  const { full, can, toggle } = useFullscreen();
  useAwake();

  const at = boards.findIndex((b) => b.id === board.id);
  const step = (by: number) => boards.length > 1 && navigate(boardPath(boards[(at + by + boards.length) % boards.length]!));
  const editPath = `/wall/${board.id ? encodeURIComponent(board.id) : 'new'}/edit`;

  useEffect(() => {
    if (board.id) rememberBoard(board.id);
  }, [board.id]);

  const rotate = board.config.rotateSeconds;
  const nextPath = boards.length > 1 && at >= 0 ? boardPath(boards[(at + 1) % boards.length]!) : null;
  useEffect(() => {
    if (!rotate || !nextPath) return;
    const t = setTimeout(() => navigate(nextPath), rotate * 1000);
    return () => clearTimeout(t);
  }, [rotate, nextPath, navigate]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || (e.target instanceof HTMLElement && e.target.closest('input, textarea, select'))) return;
      if (e.key === 'f' || e.key === 'F') toggle();
      else if (e.key === 'ArrowRight') step(1);
      else if (e.key === 'ArrowLeft') step(-1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <main className="wall" data-idle={active ? undefined : 'true'}>
      <Board name={board.name} config={board.config} printers={printers} status={status} />
      <div className="wbar" role="toolbar" aria-label="Wall controls">
        {boards.length > 1 && (
          <>
            <button type="button" className="wbar-btn" onClick={() => step(-1)} aria-label="Previous board">
              ‹
            </button>
            <span className="wbar-name">
              {board.name}
              <small>
                {at + 1} of {boards.length}
              </small>
            </span>
            <button type="button" className="wbar-btn" onClick={() => step(1)} aria-label="Next board">
              ›
            </button>
            <i aria-hidden="true" />
          </>
        )}
        <Link className="wbar-btn" to={editPath}>
          Arrange
        </Link>
        {board.id && (
          <Link className="wbar-btn" to="/wall/new/edit">
            New board
          </Link>
        )}
        {can && (
          <button type="button" className="wbar-btn" onClick={toggle}>
            {full ? 'Exit full screen' : 'Full screen'}
          </button>
        )}
        <i aria-hidden="true" />
        <Link className="wbar-btn" to="/printers">
          Back to Printhub
        </Link>
      </div>
    </main>
  );
}

/**
 * The wall: one of the viewer's boards over the whole window, for a monitor that may have no mouse. Nothing here
 * scrolls. The controls sit at the bottom centre and show only while the pointer moves, so the corners stay free
 * for what the board puts there.
 */
export function Wall() {
  const { boardId } = useParams();
  const editing = useMatch('/wall/:boardId/edit') !== null;
  const queryClient = useQueryClient();
  const boards = useBoards();
  const { summaries, live } = usePrintersLive();
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: queueKeys.all });
    void queryClient.invalidateQueries({ queryKey: maintenanceKeys.all });
    void queryClient.invalidateQueries({ queryKey: boardKeys.today });
  };
  useLiveSnapshots({ onQueue: refresh, onJob: refresh, onReconnect: refresh });

  useEffect(() => {
    const was = document.title;
    document.title = 'Wall · Printhub';
    return () => {
      document.title = was;
    };
  }, []);

  if (boards.isError || summaries.isError) {
    const failed = boards.isError ? boards : summaries;
    return (
      <main className="wall wall-msg">
        <FormError>{failed.error!.message}</FormError>
        <button type="button" className="btn" onClick={() => void failed.refetch()}>
          Try again
        </button>
        <Link to="/printers">Back to Printhub</Link>
      </main>
    );
  }
  if (boards.isPending || summaries.isPending) return <main className="wall" aria-busy="true" aria-label="Loading the wall" />;

  const list = boards.data;
  let board: BoardView | undefined;
  if (boardId === 'new') board = { ...UNSAVED_BOARD, name: list.length > 0 ? 'New board' : UNSAVED_BOARD.name };
  else if (boardId) board = list.find((b) => b.id === boardId);
  else board = list.find((b) => b.id === lastBoardId()) ?? list[0] ?? UNSAVED_BOARD;
  if (!board || (boardId === 'new' && !editing)) return <Navigate to="/wall" replace />;

  const printers = summaries.data
    .filter((p) => !live.removed.has(p.id))
    .map((p): WallPrinter => ({ ...p, snapshot: live.snapshots.get(p.id) ?? null }));

  if (editing) return <BoardEditor key={board.id} board={board} printers={printers} status={live.status} />;
  return <Screen board={board} boards={list} printers={printers} status={live.status} />;
}
