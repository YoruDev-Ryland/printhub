import type { FastifyRequest } from 'fastify';
import { HttpError } from '../http-error.js';

/**
 * Refuses a request whose `Origin` names a different host than the one it was sent to, case-insensitive. Browsers always
 * send `Origin` on cross-site writes and WebSocket upgrades; non-browser clients usually omit it and pass.
 *
 * The host it was sent to is the `Host` header or `req.host`, which is the X-Forwarded-Host of a trusted proxy
 * (PRINTHUB_TRUSTED_PROXIES) and otherwise the `Host` header too: X-Forwarded-Host from any other peer is ignored.
 */
export function assertSameOrigin(req: FastifyRequest): void {
  const origin = req.headers.origin;
  if (origin === undefined) return;
  let host: string | null = null;
  try {
    host = new URL(origin).host.toLowerCase();
  } catch {
    // unparseable (including the literal "null") falls through to the refusal
  }
  if (host === null) throw new HttpError(403, 'Cross-origin request refused');
  // `tailscale serve` and most proxies pass Host through unchanged; one that rewrites it must be trusted so its
  // X-Forwarded-Host counts.
  const candidates = [req.headers.host, req.host];
  if (!candidates.some((c) => c?.trim().toLowerCase() === host)) throw new HttpError(403, 'Cross-origin request refused');
}
