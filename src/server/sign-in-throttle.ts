import type { HiveError } from '@hivemagnus/hive-common/errors';
import { rateLimitError } from '@hivemagnus/hive-common/rate-limit';

/**
 * Sign-in throttling that cannot be used to lock someone else out.
 *
 * - Only failed attempts count. An attempt is reserved while its password is checked and given
 *   back when the sign-in succeeds.
 * - A sign-in is refused only for failures that came from the same client address: too many
 *   for this account from this address, or too many from this address for any account.
 * - Failures for an account from other addresses never refuse a sign-in. They space out that
 *   account's password checks by a growing, bounded delay, so a correct password still signs
 *   in and guessing one account is slower however many addresses take part.
 */

/** Counts attempts per key in a fixed window. In-process, or shared through Redis. */
export type AttemptCounters = {
  /** Counts one attempt; the count includes it. `resetMs` is how long until the window ends. */
  add(scope: string, key: string, windowMs: number): Promise<{ count: number; resetMs: number }>;
  /** Gives back one counted attempt. */
  remove(scope: string, key: string): Promise<void>;
  /** The attempts counted in the current window. */
  count(scope: string, key: string): Promise<number>;
  /** Forgets a key. */
  clear(scope: string, key: string): Promise<void>;
};

export type SignInThrottleOptions = {
  counters: AttemptCounters;
  /** Failed sign-ins for one account from one client address before that address is refused for it. */
  accountAddressLimit: number;
  /** Failed sign-ins from one client address, for any account, before that address is refused. */
  addressLimit: number;
  /** Called for each sign-in checked and each one refused, for telemetry. */
  onCheck?: (refused: boolean) => void;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
};

export type SignInAttempt = {
  /** The password was wrong or the account cannot sign in: the reservation becomes a counted failure. */
  failed(): Promise<void>;
  /** Signed in: nothing is counted and this address's failures for the account are forgotten. */
  succeeded(): Promise<void>;
  /** The attempt ended without a verdict on the password (an overload or an internal error). */
  abandoned(): Promise<void>;
};

/** The allowance of failures for one account from one address refills over this window. */
export const ACCOUNT_ADDRESS_WINDOW_MS = 15 * 60_000;
/** Failures from one address, for any account, are counted per minute. */
export const ADDRESS_WINDOW_MS = 60_000;
/** Failures for one account, from any address, are remembered this long for the delay. */
export const ACCOUNT_WINDOW_MS = 15 * 60_000;
/** An account's first failures in the window add no delay, so a typing mistake costs nothing. */
export const DELAY_FREE_FAILURES = 3;
const DELAY_BASE_MS = 250;
/** The longest wait a sign-in is given, and the widest spacing between an account's password checks. */
export const DELAY_MAX_MS = 5_000;
/** Sign-ins held back at once. Past this a sign-in is checked without waiting rather than refused. */
const MAXIMUM_DELAYED = 100;
const MAXIMUM_TRACKED_ACCOUNTS = 10_000;

export class SignInThrottle {
  /** Per account: when its latest password check was scheduled. */
  private readonly schedule = new Map<string, number>();
  /** Per account: attempts whose password is being checked. They may all fail, so they count for the delay. */
  private readonly inFlight = new Map<string, number>();
  private delayed = 0;
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<void>;

  public constructor(private readonly options: SignInThrottleOptions) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => { setTimeout(resolve, milliseconds); }));
  }

  /**
   * Call before checking the password. Throws the 429 `rate_limited` error when this client
   * address has failed too often; otherwise waits out the account's delay and returns the
   * attempt, which the caller must settle with `failed()`, `succeeded()` or `abandoned()`.
   */
  public async begin(account: string, address: string): Promise<SignInAttempt> {
    const { counters } = this.options;
    const pair = `${account}\u0000${address}`;
    const fromAddress = await counters.add('address', address, ADDRESS_WINDOW_MS);
    if (fromAddress.count > this.options.addressLimit) {
      await counters.remove('address', address);
      throw this.refused(fromAddress.resetMs);
    }
    const forPair = await counters.add('account-address', pair, ACCOUNT_ADDRESS_WINDOW_MS);
    if (forPair.count > this.options.accountAddressLimit) {
      await counters.remove('account-address', pair);
      await counters.remove('address', address);
      throw this.refused(forPair.resetMs);
    }
    this.options.onCheck?.(false);
    const ahead = this.inFlight.get(account) ?? 0;
    this.inFlight.set(account, ahead + 1);
    let settled = false;
    const settle = async (work: () => Promise<void>): Promise<void> => {
      if (settled) return;
      settled = true;
      const remaining = (this.inFlight.get(account) ?? 1) - 1;
      if (remaining <= 0) this.inFlight.delete(account);
      else this.inFlight.set(account, remaining);
      await work();
    };
    const attempt: SignInAttempt = {
      failed: () => settle(async () => {
        await counters.add('account', account, ACCOUNT_WINDOW_MS);
      }),
      succeeded: () => settle(async () => {
        await counters.remove('address', address);
        await counters.clear('account-address', pair);
        await counters.clear('account', account);
        this.schedule.delete(account);
      }),
      abandoned: () => settle(async () => {
        await counters.remove('account-address', pair);
        await counters.remove('address', address);
      })
    };
    try {
      // Attempts already under way count like failures, so a burst sent at once is spaced out too.
      const wait = this.delayFor(account, (await counters.count('account', account)) + ahead);
      if (wait > 0) {
        this.delayed += 1;
        try {
          await this.sleep(wait);
        } finally {
          this.delayed -= 1;
        }
      }
    } catch (error) {
      await attempt.abandoned();
      throw error;
    }
    return attempt;
  }

  /**
   * How long this sign-in waits, given the account's recent failures and attempts under way.
   * Once an account has more than a few, its password
   * checks are spaced by a gap that doubles with each further failure up to `DELAY_MAX_MS`.
   * Attempts arriving together queue behind one another, but no attempt waits longer than
   * `DELAY_MAX_MS`: the delay slows guessing and never turns a correct password away.
   */
  private delayFor(account: string, failures: number): number {
    if (failures < DELAY_FREE_FAILURES) return 0;
    const now = this.now();
    const gap = Math.min(DELAY_MAX_MS, DELAY_BASE_MS * 2 ** Math.min(failures - DELAY_FREE_FAILURES, 16));
    const previous = this.schedule.get(account);
    const start = previous === undefined ? now : Math.min(Math.max(now, previous + gap), now + DELAY_MAX_MS);
    if (this.delayed >= MAXIMUM_DELAYED && start > now) return 0;
    // Re-inserting keeps the map ordered by last use, so the oldest entries are the first to go.
    this.schedule.delete(account);
    this.schedule.set(account, start);
    for (const key of this.schedule.keys()) {
      if (this.schedule.size <= MAXIMUM_TRACKED_ACCOUNTS) break;
      this.schedule.delete(key);
    }
    return start - now;
  }

  private refused(resetMs: number): HiveError {
    this.options.onCheck?.(true);
    return rateLimitError({ allowed: false, limit: 0, remaining: 0, retryAfterMs: resetMs, resetMs });
  }
}

/** Fixed-window attempt counts held in this process, bounded to `maximumKeys` (least recently used go first). */
export class LocalAttemptCounters implements AttemptCounters {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  public constructor(
    private readonly maximumKeys: number,
    private readonly now: () => number = Date.now
  ) {}

  public add(scope: string, key: string, windowMs: number): Promise<{ count: number; resetMs: number }> {
    const name = `${scope}\u0000${key}`;
    const now = this.now();
    const current = this.live(name, now);
    const next = current === undefined ? { count: 1, resetAt: now + windowMs } : { count: current.count + 1, resetAt: current.resetAt };
    this.windows.delete(name);
    this.windows.set(name, next);
    for (const oldest of this.windows.keys()) {
      if (this.windows.size <= this.maximumKeys) break;
      this.windows.delete(oldest);
    }
    return Promise.resolve({ count: next.count, resetMs: next.resetAt - now });
  }

  public remove(scope: string, key: string): Promise<void> {
    const name = `${scope}\u0000${key}`;
    const current = this.live(name, this.now());
    if (current !== undefined) {
      if (current.count <= 1) this.windows.delete(name);
      else current.count -= 1;
    }
    return Promise.resolve();
  }

  public count(scope: string, key: string): Promise<number> {
    return Promise.resolve(this.live(`${scope}\u0000${key}`, this.now())?.count ?? 0);
  }

  public clear(scope: string, key: string): Promise<void> {
    this.windows.delete(`${scope}\u0000${key}`);
    return Promise.resolve();
  }

  private live(name: string, now: number): { count: number; resetAt: number } | undefined {
    const current = this.windows.get(name);
    if (current !== undefined && current.resetAt <= now) {
      this.windows.delete(name);
      return undefined;
    }
    return current;
  }
}
