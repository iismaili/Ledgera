export interface RateLimitPolicy {
  readonly limit: number;
  readonly windowMs: number;
}

export interface RateLimitResult {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
}

export const AUTH_RATE_LIMITS = {
  loginAccountIp: { limit: 5, windowMs: 15 * 60 * 1000 },
  loginIp: { limit: 20, windowMs: 15 * 60 * 1000 },
  mfaSession: { limit: 5, windowMs: 10 * 60 * 1000 },
  recoveryEmail: { limit: 3, windowMs: 60 * 60 * 1000 },
  recoveryIp: { limit: 10, windowMs: 60 * 60 * 1000 },
  fileAccessUser: { limit: 20, windowMs: 60 * 1000 },
} as const satisfies Record<string, RateLimitPolicy>;

/**
 * Kayan pencere (sliding-window) rate-limit ve brute-force koruma servisi.
 * Üretimde Redis uyumlu aynı arayüzle değiştirilebilir; deterministik test için saat enjekte edilir.
 */
export class RateLimitService {
  private readonly buckets = new Map<string, number[]>();

  constructor(private readonly nowFn: () => number = () => Date.now()) {}

  check(key: string, policy: RateLimitPolicy): RateLimitResult {
    const now = this.nowFn();
    const cutoff = now - policy.windowMs;
    const recent = (this.buckets.get(key) ?? []).filter((ts) => ts > cutoff);
    this.buckets.set(key, recent);

    if (recent.length >= policy.limit) {
      const oldest = recent[0] ?? now;
      const retryAfterMs = Math.max(1000, oldest + policy.windowMs - now);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
      };
    }

    return {
      allowed: true,
      remaining: Math.max(0, policy.limit - recent.length),
      retryAfterSeconds: 0,
    };
  }

  consume(key: string, policy: RateLimitPolicy): RateLimitResult {
    const pre = this.check(key, policy);
    if (!pre.allowed) {
      return pre;
    }
    const now = this.nowFn();
    const list = this.buckets.get(key) ?? [];
    list.push(now);
    this.buckets.set(key, list);

    return {
      allowed: true,
      remaining: Math.max(0, policy.limit - list.length),
      retryAfterSeconds: 0,
    };
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  clearAll(): void {
    this.buckets.clear();
  }
}
