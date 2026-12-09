import { describe, expect, it } from 'vitest';
import type { JobView } from '@printhub/shared';
import {
  approvalEvent,
  bedEvent,
  discordPayload,
  errorEvent,
  escapeDiscord,
  failedEvent,
  finishedEvent,
  maintenanceEvent,
  ntfyPayload,
  pausedEvent,
  testEvent,
} from '../src/notifications/format.js';

const printer = { id: 'p1', name: 'Voron' };
const at = Date.UTC(2026, 11, 7, 12, 0, 0);
const base = 'https://hub.example/app';
const job = (over: Partial<JobView> = {}): JobView => ({
  id: 'j1',
  printerId: 'p1',
  status: 'finished',
  fileName: 'benchy.3mf',
  plate: 1,
  user: { id: 'u1', username: 'ada' },
  createdAt: 0,
  startedAt: 0,
  endedAt: 0,
  error: null,
  hasThumbnail: false,
  hasPhoto: false,
  source: 'printhub', progressPct: null, usedG: null, cost: null, costPartial: false, currency: null, timelapse: null,
  ...over,
});

describe('copy', () => {
  it('finished', () => {
    const e = finishedEvent({ printer, job: job(), publicUrl: base, at });
    expect([e.kind, e.title, e.body, e.userIds, e.actorId]).toEqual(['finished', 'Print finished on Voron', 'benchy.3mf · started by ada', ['u1'], null]);
    expect(finishedEvent({ printer, job: job({ user: null }), publicUrl: null, at })).toMatchObject({ body: 'benchy.3mf', userIds: [] });
  });
  it('failed', () => {
    const f = (over: Partial<JobView>) => failedEvent({ printer, job: job(over), publicUrl: null, at });
    expect(f({ status: 'failed', error: 'Thermal runaway' })).toMatchObject({ title: 'Print failed on Voron', body: 'benchy.3mf: Thermal runaway' });
    expect(f({ status: 'failed' }).body).toBe('benchy.3mf: The print stopped before it finished');
    expect(f({ status: 'start_failed', error: 'No filament' })).toMatchObject({ title: "Print didn't start on Voron", body: 'benchy.3mf: No filament' });
    expect(f({ status: 'start_failed' }).body).toBe('benchy.3mf');
  });
  it('attention', () => {
    const paused = (fileName: string | null, actor: { id: string; username: string } | null) =>
      pausedEvent({ printer, fileName, actor, userIds: ['u1'], publicUrl: null, at });
    const ada = { id: 'u2', username: 'bob' };
    expect(paused('a.3mf', ada)).toMatchObject({ kind: 'attention', title: 'Voron paused', body: 'a.3mf · paused by bob', actorId: 'u2' });
    expect(paused(null, ada).body).toBe('Paused by bob');
    expect(paused('a.3mf', null)).toMatchObject({ body: 'a.3mf is paused. Check the printer', actorId: null });
    expect(paused(null, null).body).toBe('Check the printer');
    const err = (message: string | null) => errorEvent({ printer, message, userIds: [], publicUrl: null, at });
    expect(err('Jam')).toMatchObject({ title: 'Voron needs attention', body: 'Jam' });
    expect(err(null).body).toBe('The printer reported an error');
  });
  it('bed with 1 and with 3', () => {
    const b = (count: number) => bedEvent({ printer, count, userIds: ['u1'], publicUrl: null, at });
    expect(b(1)).toMatchObject({ title: 'Voron is waiting for a clear bed', body: '1 print is waiting. Confirm the bed is clear to start it' });
    expect(b(3).body).toBe('3 prints are waiting. Confirm the bed is clear to start the next one');
  });
  it('maintenance due and overdue', () => {
    const m = (unit: 'hours' | 'prints' | 'days', used: number, every: number, state: 'due' | 'overdue') =>
      maintenanceEvent({ printer, task: { name: 'Oil the rails', unit, used, every, state }, publicUrl: null, at });
    expect(m('hours', 212.04, 200, 'due')).toMatchObject({
      kind: 'maintenance',
      printerId: 'p1',
      userIds: [],
      actorId: null,
      title: 'Voron: Oil the rails is due',
      body: '212 of 200 print hours',
    });
    expect(m('hours', 251.26, 200, 'overdue')).toMatchObject({ title: 'Voron: Oil the rails is overdue', body: '251.3 of 200 print hours' });
    expect(m('prints', 52, 50, 'due').body).toBe('52 of 50 prints');
    expect(m('days', 7.25, 7, 'due').body).toBe('7.3 of 7 days');
  });
  it('approval and test', () => {
    const e = approvalEvent({ printer, requester: { id: 'u3', username: 'cy' }, fileName: 'x.3mf', publicUrl: null, at });
    expect(e).toMatchObject({ title: 'Print waiting for approval', body: 'cy wants to print x.3mf on Voron' });
    expect(testEvent({ at })).toMatchObject({ kind: 'test', printerId: null, title: 'Printhub test', body: 'Notifications from Printhub reach you here', link: null });
  });
});

describe('links', () => {
  it('are absent without a public URL', () => {
    expect(finishedEvent({ printer, job: job(), publicUrl: null, at }).link).toBeNull();
    const e = bedEvent({ printer, count: 1, userIds: [], publicUrl: null, at });
    expect(ntfyPayload(e, 't')).not.toHaveProperty('click');
    expect(ntfyPayload(e, 't')).not.toHaveProperty('actions');
    expect(discordPayload(e).embeds).toEqual([expect.not.objectContaining({ url: expect.anything() })]);
  });
  it('follow the event kind', () => {
    expect(finishedEvent({ printer, job: job(), publicUrl: base, at }).link).toBe(`${base}/printers/p1`);
    expect(bedEvent({ printer, count: 1, userIds: [], publicUrl: base, at }).link).toBe(`${base}/printers/p1?confirm-bed=1`);
    expect(approvalEvent({ printer, requester: { id: 'u', username: 'u' }, fileName: 'f', publicUrl: base, at }).link).toBe(`${base}/queue`);
    const task = { name: 't', unit: 'prints', used: 1, every: 1, state: 'due' } as const;
    expect(maintenanceEvent({ printer, task, publicUrl: base, at }).link).toBe(`${base}/printers/p1/maintenance`);
  });
});

describe('ntfy payload', () => {
  const mk = (kind: string) => {
    const e = { ...testEvent({ at }), kind, link: `${base}/x` } as ReturnType<typeof testEvent>;
    return ntfyPayload(e, 'top');
  };
  it('tags and priority', () => {
    const rows: Array<[string, string, number]> = [
      ['finished', 'white_check_mark', 3],
      ['failed', 'x', 4],
      ['attention', 'warning', 4],
      ['bed', 'broom', 3],
      ['approval', 'raised_hand', 3],
      ['maintenance', 'wrench', 3],
      ['test', 'wave', 3],
    ];
    for (const [kind, tag, priority] of rows) expect(mk(kind)).toMatchObject({ topic: 'top', tags: [tag], priority });
  });
  it('click for all, actions only for bed, approval and maintenance', () => {
    expect(mk('finished')).toMatchObject({ click: `${base}/x` });
    expect(mk('finished')).not.toHaveProperty('actions');
    expect(mk('bed').actions).toEqual([{ action: 'view', label: 'Open Printhub', url: `${base}/x` }]);
    expect(mk('approval').actions).toHaveLength(1);
    expect(mk('maintenance').actions).toEqual([{ action: 'view', label: 'Open Printhub', url: `${base}/x` }]);
  });
  it('carries title and message', () => {
    expect(ntfyPayload(testEvent({ at }), 't')).toMatchObject({ title: 'Printhub test', message: 'Notifications from Printhub reach you here' });
  });
});

describe('discord payload', () => {
  it('colours', () => {
    const colour = (kind: string) => (discordPayload({ ...testEvent({ at }), kind } as ReturnType<typeof testEvent>).embeds as Array<{ color: number }>)[0]!.color;
    expect(colour('finished')).toBe(0x3fb950);
    expect(colour('failed')).toBe(0xe5534b);
    expect(colour('attention')).toBe(0xf2994a);
    expect(colour('bed')).toBe(0xf2994a);
    expect(colour('approval')).toBe(0x8b949e);
    expect(colour('maintenance')).toBe(0xf2994a);
    expect(colour('test')).toBe(0x8b949e);
  });
  it('shape and no mentions', () => {
    const e = finishedEvent({ printer, job: job(), publicUrl: base, at });
    expect(discordPayload(e)).toEqual({
      username: 'Printhub',
      allowed_mentions: { parse: [] },
      embeds: [
        {
          title: 'Print finished on Voron',
          description: 'benchy.3mf · started by ada',
          url: `${base}/printers/p1`,
          timestamp: '2026-12-07T12:00:00.000Z',
          color: 0x3fb950,
        },
      ],
    });
  });
  it('escapes untrusted text', () => {
    const name = '@everyone [click](http://x) **boom**' + 'a'.repeat(5000);
    const e = finishedEvent({ printer: { id: 'p1', name: 'P'.repeat(400) }, job: job({ fileName: name }), publicUrl: null, at });
    const embed = (discordPayload(e).embeds as Array<{ title: string; description: string }>)[0]!;
    expect(embed.description).not.toMatch(/(?<!\\)[@[*]/);
    expect(embed.description.length).toBeLessThanOrEqual(4096);
    expect(embed.description.startsWith('\\@everyone \\[click\\]\\(http://x\\) \\*\\*boom\\*\\*')).toBe(true);
    expect(embed.title.length).toBeLessThanOrEqual(256);
    expect(escapeDiscord('\\*_~`|[]()<>#-@')).toBe('\\\\\\*\\_\\~\\`\\|\\[\\]\\(\\)\\<\\>\\#\\-\\@');
  });
  it('never ends on a dangling backslash', () => {
    const e = { ...testEvent({ at }), body: '*'.repeat(3000) };
    const d = (discordPayload(e).embeds as Array<{ description: string }>)[0]!.description;
    expect(d.length).toBe(4096);
    expect(d.endsWith('\\*')).toBe(true);
  });
});
