import { JWT_CLOCK_TOLERANCE_SECONDS } from "@qooqi/contracts";

export const DEFAULT_JWT_REPLAY_CACHE_MAX_ENTRIES = 100_000;

export interface JwtReplayCacheOptions {
  readonly maxEntries?: number | undefined;
}

export class JwtReplayCache {
  readonly #entries = new Map<string, number>();
  readonly #maxEntries: number;
  #minExpiresAt = Number.POSITIVE_INFINITY;
  #opsSinceSweep = 0;

  constructor(options: JwtReplayCacheOptions = {}) {
    const requested = options.maxEntries ?? DEFAULT_JWT_REPLAY_CACHE_MAX_ENTRIES;
    this.#maxEntries =
      Number.isSafeInteger(requested) && requested > 0
        ? requested
        : DEFAULT_JWT_REPLAY_CACHE_MAX_ENTRIES;
  }

  get size(): number {
    return this.#entries.size;
  }

  #sweepExpired(nowSeconds: number): void {
    let minRemaining = Number.POSITIVE_INFINITY;
    for (const [key, expiresAt] of this.#entries) {
      if (expiresAt < nowSeconds) {
        this.#entries.delete(key);
      } else if (expiresAt < minRemaining) {
        minRemaining = expiresAt;
      }
    }
    this.#minExpiresAt = minRemaining;
    this.#opsSinceSweep = 0;
  }

  /**
   * Remembers a jti until the token can no longer be accepted. Verification
   * allows `clockTolerance` past `exp`, so an entry retained only to `exp`
   * is swept while the JWT is still valid — and the token replays in that
   * window. Retention therefore extends by the same tolerance the verifier
   * grants, matching the shipped relay's cache.
   */
  consume(
    jti: string,
    expiresAtSeconds: number,
    nowSeconds = Math.floor(Date.now() / 1_000),
  ): void {
    const existing = this.#entries.get(jti);
    if (existing !== undefined) {
      if (existing >= nowSeconds) {
        throw new Error("JWT jti has already been used");
      }
      this.#entries.delete(jti);
    }

    this.#opsSinceSweep += 1;
    if (
      this.#entries.size >= this.#maxEntries ||
      (this.#entries.size > 0 &&
        nowSeconds > this.#minExpiresAt &&
        this.#opsSinceSweep >= Math.max(64, this.#entries.size))
    ) {
      this.#sweepExpired(nowSeconds);
    }

    if (this.#entries.size >= this.#maxEntries) {
      throw new Error("JWT replay cache capacity exceeded");
    }

    const retainUntil = expiresAtSeconds + JWT_CLOCK_TOLERANCE_SECONDS;
    this.#entries.set(jti, retainUntil);
    if (retainUntil < this.#minExpiresAt) {
      this.#minExpiresAt = retainUntil;
    }
  }
}
