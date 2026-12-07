export type FetchFn = typeof fetch;
export type SendResult =
  | { ok: true }
  | { ok: false; retry: boolean; retryAfterMs?: number; reason: 'status' | 'timeout' | 'network'; status?: number };
type Failure = Exclude<SendResult, { ok: true }>;

const TIMEOUT_MS = 10_000;

async function post(fetchFn: FetchFn, url: string, headers: Record<string, string>, payload: object, readRetryBody: boolean): Promise<SendResult> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const name = (err as { name?: string } | null)?.name;
    return { ok: false, retry: true, reason: name === 'AbortError' || name === 'TimeoutError' ? 'timeout' : 'network' };
  }

  const status = res.status;
  if (status >= 200 && status < 300) {
    void res.body?.cancel().catch(() => {});
    return { ok: true };
  }
  if (status === 429) {
    let retryAfterMs: number | undefined;
    if (readRetryBody) {
      try {
        const body = (await res.json()) as { retry_after?: unknown };
        if (typeof body.retry_after === 'number' && Number.isFinite(body.retry_after) && body.retry_after >= 0) {
          retryAfterMs = Math.round(body.retry_after * 1000);
        }
      } catch {
        // Not JSON; fall back to the header.
      }
    } else {
      void res.body?.cancel().catch(() => {});
    }
    if (retryAfterMs === undefined) {
      const header = res.headers.get('retry-after')?.trim();
      const h = Number(header);
      if (header && Number.isFinite(h) && h >= 0) retryAfterMs = Math.round(h * 1000);
    }
    const out: Failure = { ok: false, retry: true, reason: 'status', status };
    if (retryAfterMs !== undefined) out.retryAfterMs = retryAfterMs;
    return out;
  }
  void res.body?.cancel().catch(() => {});
  return { ok: false, retry: status >= 500, reason: 'status', status };
}

export function sendDiscord(fetchFn: FetchFn, url: string, payload: object): Promise<SendResult> {
  return post(fetchFn, url, {}, payload, true);
}

export function sendNtfy(fetchFn: FetchFn, server: string, token: string | null, payload: object): Promise<SendResult> {
  return post(fetchFn, server + '/', token ? { authorization: `Bearer ${token}` } : {}, payload, false);
}

/** The reason shown when a test send fails. */
export function failureText(r: Failure): string {
  if (r.reason === 'timeout') return "the server didn't answer in time";
  if (r.reason === 'network') return "couldn't reach the server";
  return `the server answered ${r.status}`;
}
