import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import type { CameraState } from '../src/components/CameraView';
import { CameraCycler, GIVE_UP_S, PRELOAD_S, REVIVE_S, type Feed } from '../src/components/wall/CameraCycler';

/** Each mounted camera, by printer: how to tell the cycler what its stream is doing. */
const players = new Map<string, (s: CameraState) => void>();
let mounts: string[] = [];

vi.mock('../src/components/CameraView', async () => {
  const { useEffect } = await import('react');
  return {
    CameraView: ({ printerId, className, onState }: { printerId: string; className: string; onState: (s: CameraState) => void }) => {
      useEffect(() => {
        mounts.push(printerId);
        return () => void players.delete(printerId);
      }, [printerId]);
      players.set(printerId, onState);
      return <div data-testid={`cam-${printerId}`} className={className} />;
    },
  };
});

const feed = (id: string): Feed => ({ key: `${id}/main`, printerId: id, cameraId: 'main', label: id });
const tell = (id: string, s: CameraState) => act(() => players.get(id)!(s));
const pass = (seconds: number) => act(() => vi.advanceTimersByTimeAsync(seconds * 1000));
const showing = () => document.querySelector('.wcam-on')!.getAttribute('data-testid');
const up = () => [...document.querySelectorAll('[data-testid^=cam-]')].map((e) => e.getAttribute('data-testid'));

beforeEach(() => {
  vi.useFakeTimers();
  players.clear();
  mounts = [];
});
afterEach(() => vi.useRealTimers());

describe('a camera taking turns', () => {
  it('loads the next camera out of sight shortly before its turn and cuts to it only once it plays', async () => {
    render(<CameraCycler feeds={[feed('a'), feed('b'), feed('c')]} seconds={10}>{(f) => <p>on {f.label}</p>}</CameraCycler>);
    expect(up()).toEqual(['cam-a']);
    tell('a', 'playing');
    await pass(10 - PRELOAD_S - 0.1);
    expect(up()).toEqual(['cam-a']);
    await pass(0.2);
    // b is in the page under a, which is still the one showing
    expect(up()).toEqual(['cam-b', 'cam-a']);
    expect(showing()).toBe('cam-a');
    expect(screen.getByText('on a')).toBeInTheDocument();
    tell('b', 'connecting');
    await pass(PRELOAD_S + 1);
    // its turn has come but it is not playing yet: a stays
    expect(showing()).toBe('cam-a');
    tell('b', 'playing');
    expect(up()).toEqual(['cam-b']);
    expect(showing()).toBe('cam-b');
    expect(screen.getByText('on b')).toBeInTheDocument();
    // the player that was loading is the one now showing: it was not started again
    expect(mounts).toEqual(['a', 'b']);
  });

  it('cuts at once when the next camera was already playing at its turn', async () => {
    render(<CameraCycler feeds={[feed('a'), feed('b')]} seconds={10} />);
    await pass(10 - PRELOAD_S + 0.1);
    tell('b', 'playing');
    expect(showing()).toBe('cam-a');
    await pass(PRELOAD_S);
    expect(showing()).toBe('cam-b');
    // and round again, back to a
    await pass(10 - PRELOAD_S + 0.1);
    expect(up()).toEqual(['cam-a', 'cam-b']);
    tell('a', 'playing');
    await pass(PRELOAD_S);
    expect(showing()).toBe('cam-a');
  });

  it('passes over a camera that will not play, and keeps showing the current one meanwhile', async () => {
    render(<CameraCycler feeds={[feed('a'), feed('b'), feed('c')]} seconds={10} />);
    await pass(10 - PRELOAD_S + 0.1);
    tell('b', 'unavailable');
    expect(up()).toEqual(['cam-c', 'cam-a']);
    expect(showing()).toBe('cam-a');
    // c never answers either: after a while the round starts over with a still up
    await pass(PRELOAD_S + GIVE_UP_S + 0.1);
    expect(up()).toEqual(['cam-a']);
    await pass(10 - PRELOAD_S + 0.1);
    expect(up()).toEqual(['cam-b', 'cam-a']);
  });

  it('leaves a camera that stopped as soon as another one plays', async () => {
    render(<CameraCycler feeds={[feed('a'), feed('b')]} seconds={60} />);
    tell('a', 'playing');
    await pass(5);
    tell('a', 'unavailable');
    expect(up()).toEqual(['cam-b', 'cam-a']);
    tell('b', 'playing');
    expect(showing()).toBe('cam-b');
  });

  it('with one camera never changes, and starts it afresh if it stops', async () => {
    render(<CameraCycler feeds={[feed('a')]} seconds={10} />);
    await pass(60);
    expect(mounts).toEqual(['a']);
    tell('a', 'unavailable');
    await pass(REVIVE_S + 0.1);
    expect(mounts).toEqual(['a', 'a']);
    expect(up()).toEqual(['cam-a']);
  });

  it('follows the list when the camera showing drops out of it', async () => {
    const { rerender } = render(<CameraCycler feeds={[feed('a'), feed('b')]} seconds={10} />);
    rerender(<CameraCycler feeds={[feed('b')]} seconds={10} />);
    expect(showing()).toBe('cam-b');
    rerender(<CameraCycler feeds={[]} seconds={10} />);
    expect(up()).toEqual([]);
  });
});
