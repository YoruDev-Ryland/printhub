import ipaddr from 'ipaddr.js';

/**
 * Sign-in throttling, in memory (it resets when the hub restarts).
 *
 * - Per client address: at most `maxPerAddress` unsuccessful sign-ins per window. IPv6 clients are counted by
 *   their /64 (one client usually holds the whole /64), IPv4-mapped IPv6 addresses as plain IPv4.
 * - Per username, counted across every address: at most `maxPerUsername` per window, so one account cannot be
 *   guessed at from many addresses.
 *
 * A window starts at a key's first attempt and lasts `windowMs`; while a key is at its limit, attempts are
 * refused until that window ends (so for at most `windowMs`). Refused attempts are not counted.
 *
 * Attempts are counted when they are let through (`begin`), before the password is checked, so parallel guesses
 * cannot all pass the check before any of them is recorded. `succeeded` forgets the username's attempts and that
 * username's share of the address's count (attempts on other usernames from the same address stay, so signing in
 * to one's own account does not reset the address).
 *
 * Lockout protection: a username at its limit still accepts attempts from an address it signed in from
 * successfully within `knownForMs`, but at most `maxPerUsername` per window from that address for that username,
 * on top of the address's own limit. Someone guessing from elsewhere cannot keep the owner out of their usual
 * network, and someone sharing that network gets no more guesses than anywhere else.
 *
 * Every table holds at most `maxKeys` entries (default 100,000). An entry is only ever removed when its window has
 * passed (or by a success), never to make room: dropping a live count would let a flood of new keys reset it. When
 * the address or username table is full of live entries, an attempt that needs a new entry there is refused until
 * the earliest of them expires (failing closed). The per-address-and-username table fails open instead: an attempt
 * it cannot count gets no exemption and gives back no share on success.
 */

export interface LoginThrottleOptions {
  now?: () => number;
  windowMs?: number;
  maxPerAddress?: number;
  maxPerUsername?: number;
  knownForMs?: number;
  maxKeys?: number;
}

export interface Refusal {
  /** Time until the attempt would be accepted again. */
  retryAfterMs: number;
}

const MINUTE = 60_000;

/** The user-facing text for a refused sign-in: whole minutes, rounded up, at least one. */
export function throttleMessage(retryAfterMs: number): string {
  const minutes = Math.max(1, Math.ceil(retryAfterMs / MINUTE));
  return `Too many failed sign-ins. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

/** The key a client address is counted under: plain IPv4, an IPv6 /64, or the string itself if it does not parse. */
export function addressKey(address: string): string {
  if (!ipaddr.isValid(address)) return address;
  let addr = ipaddr.parse(address);
  if (addr.kind() === 'ipv6' && (addr as ipaddr.IPv6).isIPv4MappedAddress()) addr = (addr as ipaddr.IPv6).toIPv4Address();
  if (addr.kind() === 'ipv4') return addr.toString();
  const parts = (addr as ipaddr.IPv6).parts.slice(0, 4).map((p) => p.toString(16));
  return `${parts.join(':')}::/64`;
}

interface Counter {
  count: number;
  resetAt: number;
}

/** Counters per key within a window, at most `maxKeys` of them; live entries are never dropped to make room. */
class CounterTable {
  private readonly map = new Map<string, Counter>();
  /** When full: the earliest window end found by the last sweep. */
  private fullUntil = 0;
  constructor(
    private readonly maxKeys: number,
    readonly limit: number,
  ) {}

  /** The live counter for `key`, dropping it if its window has passed. */
  get(key: string, now: number): Counter | undefined {
    const c = this.map.get(key);
    if (c && c.resetAt <= now) {
      this.map.delete(key);
      return undefined;
    }
    return c;
  }

  /**
   * Whether `key` can be counted: it is already tracked, or there is room for it once expired entries are swept
   * out. Nothing live is ever dropped (dropping a live count would let a flood reset it). When there is no room,
   * returns how long until the earliest entry expires.
   */
  room(key: string, now: number): { waitMs: number } | null {
    if (this.get(key, now) || this.map.size < this.maxKeys) return null;
    // While full, nothing can have expired before the earliest window end seen at the last sweep (entries added
    // since end later), so skip the scan until then: a stream of refused attempts costs no more than a lookup.
    if (now < this.fullUntil) return { waitMs: this.fullUntil - now };
    let earliest = Infinity;
    for (const [k, c] of this.map) {
      if (c.resetAt <= now) this.map.delete(k);
      else earliest = Math.min(earliest, c.resetAt);
    }
    if (this.map.size < this.maxKeys) return null;
    this.fullUntil = earliest;
    return { waitMs: earliest - now };
  }

  /** Counts one attempt; check {@link room} first. */
  bump(key: string, now: number, windowMs: number): void {
    const c = this.get(key, now);
    if (c) c.count++;
    else this.map.set(key, { count: 1, resetAt: now + windowMs });
  }

  /** Takes `n` off `key`'s count (not below zero). */
  subtract(key: string, n: number, now: number): void {
    const c = this.get(key, now);
    if (c) c.count = Math.max(0, c.count - n);
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  get size(): number {
    return this.map.size;
  }
}

export class LoginThrottle {
  private readonly now: () => number;
  private readonly windowMs: number;
  private readonly knownForMs: number;
  private readonly maxKeys: number;
  private readonly addresses: CounterTable;
  private readonly usernames: CounterTable;
  /** Attempts per `address \n username`, for a success to take back its own share and to cap known addresses. */
  private readonly pairs: CounterTable;
  /** `address \n username` → until when that address counts as known for that username. */
  private readonly known = new Map<string, number>();

  constructor(opts: LoginThrottleOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.windowMs = opts.windowMs ?? 15 * MINUTE;
    this.knownForMs = opts.knownForMs ?? 30 * 24 * 60 * MINUTE;
    this.maxKeys = opts.maxKeys ?? 100_000;
    const maxPerUsername = opts.maxPerUsername ?? 5;
    this.addresses = new CounterTable(this.maxKeys, opts.maxPerAddress ?? 10);
    this.usernames = new CounterTable(this.maxKeys, maxPerUsername);
    this.pairs = new CounterTable(this.maxKeys, maxPerUsername);
  }

  /**
   * Call before checking a password. Returns the refusal if the attempt must be refused (nothing is counted
   * then); otherwise counts the attempt and returns null.
   */
  begin(address: string, username: string): Refusal | null {
    const now = this.now();
    const addr = addressKey(address);
    const pair = pairKey(addr, username);
    let wait = 0;
    const byAddress = this.addresses.get(addr, now);
    if (byAddress && byAddress.count >= this.addresses.limit) wait = byAddress.resetAt - now;
    const byUsername = this.usernames.get(username, now);
    let exempted = false;
    if (byUsername && byUsername.count >= this.usernames.limit) {
      const byPair = this.pairs.get(pair, now);
      exempted = this.isKnown(pair, now) && (byPair?.count ?? 0) < this.pairs.limit;
      if (!exempted) wait = Math.max(wait, byUsername.resetAt - now);
    }
    if (wait > 0) return { retryAfterMs: wait };
    // Addresses and usernames fail closed when full, so a flood can neither push a count out nor go uncounted.
    const forAddress = this.addresses.room(addr, now);
    if (forAddress) return { retryAfterMs: forAddress.waitMs };
    const forUsername = this.usernames.room(username, now);
    if (forUsername) return { retryAfterMs: forUsername.waitMs };
    // Pairs fail open: an untracked pair only gives back no share on success. But the exemption is capped by the
    // pair's count, so it is not granted when the pair cannot be counted.
    const trackPair = this.pairs.room(pair, now) === null;
    if (exempted && !trackPair) return { retryAfterMs: byUsername!.resetAt - now };
    this.addresses.bump(addr, now, this.windowMs);
    this.usernames.bump(username, now, this.windowMs);
    if (trackPair) this.pairs.bump(pair, now, this.windowMs);
    return null;
  }

  /** The attempt let through by `begin` signed in. */
  succeeded(address: string, username: string): void {
    const now = this.now();
    const addr = addressKey(address);
    const pair = pairKey(addr, username);
    this.addresses.subtract(addr, this.pairs.get(pair, now)?.count ?? 0, now);
    this.pairs.delete(pair);
    this.usernames.delete(username);
    this.known.delete(pair);
    if (this.known.size >= this.maxKeys) {
      for (const [k, until] of this.known) if (until <= now) this.known.delete(k);
      const oldest = this.known.keys().next();
      if (this.known.size >= this.maxKeys && !oldest.done) this.known.delete(oldest.value);
    }
    this.known.set(pair, now + this.knownForMs);
  }

  /** Entry counts, for tests. */
  size(): { addresses: number; usernames: number; known: number } {
    return { addresses: this.addresses.size, usernames: this.usernames.size, known: this.known.size };
  }

  private isKnown(pair: string, now: number): boolean {
    const until = this.known.get(pair);
    if (until === undefined) return false;
    if (until <= now) {
      this.known.delete(pair);
      return false;
    }
    return true;
  }
}

const pairKey = (address: string, username: string) => `${address}\n${username}`;
