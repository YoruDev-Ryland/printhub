import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { CameraView, type CameraState } from '../CameraView';

export interface Feed {
  /** Unique among the feeds: printer and camera. */
  key: string;
  printerId: string;
  cameraId: string;
  label: string;
}

/** How long before its turn the next camera starts loading, out of sight. */
export const PRELOAD_S = 2;
/** How long past its turn a camera may still be loading before the one after it is tried. */
export const GIVE_UP_S = 6;
/** A lone camera that stopped is started afresh this often. */
export const REVIVE_S = 30;

/**
 * One camera at a time out of several, each for `seconds`. The next one connects underneath the one showing shortly
 * before its turn and takes the screen only once its picture moves, so a change of camera is a cut, never a spinner.
 * A camera that will not play is passed over; the one showing stays up meanwhile.
 */
export function CameraCycler({ feeds, seconds, children }: { feeds: readonly Feed[]; seconds: number; children?: (showing: Feed) => ReactNode }) {
  const [turn, setTurn] = useState<{ cur: string | null; next: string | null; round: number }>({ cur: null, next: null, round: 0 });
  const [revive, setRevive] = useState(0);
  const [stopped, setStopped] = useState(false);
  const ready = useRef(false);
  const due = useRef(false);

  const cur = feeds.find((f) => f.key === turn.cur) ?? feeds[0] ?? null;
  const curKey = cur?.key ?? null;
  const next = feeds.length > 1 && turn.next !== curKey ? (feeds.find((f) => f.key === turn.next) ?? null) : null;
  const list = useRef(feeds);
  list.current = feeds;
  const keys = feeds.map((f) => f.key).join('|');

  const after = (key: string | null): string | null => {
    const all = list.current;
    if (all.length < 2) return null;
    return all[(all.findIndex((f) => f.key === key) + 1) % all.length]!.key;
  };
  const swap = useCallback(() => setTurn((t) => (t.next ? { cur: t.next, next: null, round: t.round + 1 } : t)), []);
  /** The camera after the one that would not play; back at the one showing, the wait starts over. */
  const passOver = useCallback(
    (showing: string | null) =>
      setTurn((t) => {
        const n = after(t.next ?? showing);
        return n === null || n === showing ? { cur: showing, next: null, round: t.round + 1 } : { ...t, cur: showing, next: n };
      }),
    [],
  );

  useEffect(() => {
    ready.current = false;
    due.current = false;
    if (curKey === null || keys.indexOf('|') < 0) return;
    const load = setTimeout(() => setTurn((t) => (t.next ? t : { ...t, cur: curKey, next: after(curKey) })), Math.max(0, seconds - PRELOAD_S) * 1000);
    const change = setTimeout(() => {
      due.current = true;
      if (ready.current) swap();
    }, seconds * 1000);
    return () => {
      clearTimeout(load);
      clearTimeout(change);
    };
  }, [curKey, turn.round, keys, seconds, swap]);

  const nextKey = next?.key ?? null;
  useEffect(() => {
    if (nextKey === null) return;
    ready.current = false;
    const t = setTimeout(() => passOver(curKey), (PRELOAD_S + GIVE_UP_S) * 1000);
    return () => clearTimeout(t);
  }, [nextKey, curKey, passOver]);

  useEffect(() => {
    setStopped(false);
  }, [curKey, revive]);
  useEffect(() => {
    if (!stopped || keys.indexOf('|') >= 0) return;
    const t = setTimeout(() => setRevive((r) => r + 1), REVIVE_S * 1000);
    return () => clearTimeout(t);
  }, [stopped, keys]);

  if (!cur) return null;

  const onCur = (s: CameraState) => {
    if (s !== 'unavailable') return;
    setStopped(true);
    // with others to show, do not sit out the rest of this one's turn
    due.current = true;
    setTurn((t) => (t.next || after(cur.key) === null ? t : { ...t, cur: cur.key, next: after(cur.key) }));
  };
  const onNext = (s: CameraState) => {
    if (s === 'playing') {
      ready.current = true;
      if (due.current) swap();
    } else if (s === 'unavailable' || s === 'relay') passOver(cur.key);
  };

  return (
    <>
      {/* The one loading is drawn first, so it sits under the one showing. Keys keep its player alive across the cut. */}
      {next && <CameraView key={next.key} printerId={next.printerId} cameraId={next.cameraId} label={next.label} fit="cover" className="wcam-view" controls={false} onState={onNext} />}
      <CameraView
        key={feeds.length > 1 ? cur.key : `${cur.key}#${revive}`}
        printerId={cur.printerId}
        cameraId={cur.cameraId}
        label={cur.label}
        fit="cover"
        className="wcam-view wcam-on"
        controls={false}
        onState={onCur}
      />
      {children?.(cur)}
    </>
  );
}
