import { vi } from 'vitest';
import { render } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { createMemoryRouter } from 'react-router';
import { AppProviders, routes } from '../src/router';

type Answer = { status: number; body?: unknown };
/** May answer later (a Promise) to hold a request open. */
type Handler = (body: unknown) => Answer | Promise<Answer>;
/** Keyed by "METHOD /path". Unmatched requests answer 404 `{error:'Not found'}`. */
export type ApiMock = Record<string, Handler>;

export interface ApiCall {
  method: string;
  path: string;
  body: unknown;
}

/**
 * Stubs `fetch`. `calls` records each request (method, path, JSON body); `signals` holds each request's AbortSignal at
 * the same index. Like real fetch, an aborted request rejects with an AbortError even if its handler answers later.
 */
export function mockApi(handlers: ApiMock) {
  const calls: ApiCall[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const signal = init?.signal ?? undefined;
    calls.push({ method, path: url.pathname, body });
    signals.push(signal);
    const h = handlers[`${method} ${url.pathname}`];
    const answer = Promise.resolve(h ? h(body) : { status: 404, body: { error: 'Not found' } });
    const aborted = new Promise<never>((_, reject) => {
      const fail = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
      if (signal?.aborted) fail();
      else signal?.addEventListener('abort', fail, { once: true });
    });
    const res = await Promise.race([answer, aborted]);
    return new Response(res.body === undefined ? null : JSON.stringify(res.body), {
      status: res.status,
      headers: { 'content-type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, signals, fetchMock };
}

export function renderApp(path: string) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(<AppProviders router={router} queryClient={queryClient} />);
  return { router, queryClient, ...utils };
}

export const signedIn = (isAdmin: boolean): ApiMock => ({
  'GET /api/setup': () => ({ status: 200, body: { needed: false } }),
  'GET /api/me': () => ({ status: 200, body: { id: 'u1', username: 'robin', isAdmin } }),
  'GET /api/printers': () => ({ status: 200, body: [] }),
});
