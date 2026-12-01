/** Drops Slack event retries. In memory (`Dedupe`) per Pod; across Pods with Redis (`RedisDedupe`, src/state/redis.ts). */
export interface EventDedupe {
  /** Returns true if `key` was already seen (and records it otherwise). */
  isDuplicate(key: string): boolean | Promise<boolean>;
  /** Release a key so a retry of a failed event is processed again. */
  forget(key: string): void | Promise<void>;
}

/**
 * Bounded TTL set, this Pod only: with more than one replica and no Redis a retry can land on another Pod, so
 * handlers must be idempotent (e.g. deterministic Onyx document IDs).
 */
export class Dedupe implements EventDedupe {
  private seen = new Map<string, number>();
  constructor(
    private ttlMs = 10 * 60_000,
    private max = 10_000,
    private now: () => number = Date.now,
  ) {}

  forget(key: string): void {
    this.seen.delete(key);
  }

  isDuplicate(key: string): boolean {
    const t = this.now();
    const prev = this.seen.get(key);
    if (prev !== undefined && t - prev < this.ttlMs) return true;
    this.seen.delete(key);
    this.seen.set(key, t);
    if (this.seen.size > this.max) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return false;
  }
}
