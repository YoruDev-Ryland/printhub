/** The hub's default limit on one start, upload included: 20 min. */
export const START_LIMIT_MS = 20 * 60_000;

/** Print starts in flight (job in `sending`), so a cancel can abort the upload and shutdown can abort them all. */
export class PendingStarts {
  private readonly byJob = new Map<string, AbortController>();

  /** @param limitMs the hub's limit on one start (upload included): its signal aborts after this long. */
  constructor(readonly limitMs = START_LIMIT_MS) {}

  add(jobId: string, controller: AbortController): void {
    this.byJob.set(jobId, controller);
  }

  remove(jobId: string): void {
    this.byJob.delete(jobId);
  }

  /** Aborts the job's start. False when none is in flight. */
  abort(jobId: string): boolean {
    const c = this.byJob.get(jobId);
    c?.abort();
    return c !== undefined;
  }

  abortAll(): void {
    for (const c of this.byJob.values()) c.abort();
  }
}
