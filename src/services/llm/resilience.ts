/* Plan 70b: deadline, one retry and a circuit breaker around any LlmProvider (docs/09 §5).

- Deadline: the whole call (both attempts and the wait between them) shares one budget, 20 s by default.
- Retry: at most once, only for timeout, network, rate_limited or a 5xx, after a 300–800 ms jitter.
  Never for another 4xx, bad output or a caller's cancel.
- Circuit breaker: 5 provider failures within 60 s open it for 30 s (calls fail at once with
  circuit_open); then a single trial call decides whether it closes or opens again. Only provider-side
  failures count, not bad model output. It lives in memory, per backend instance (docs/09 §21 risk 4).
clock, random and sleep are injected so tests are exact. */
import { LlmError, isLlmError, type LlmErrorCode, type LlmProvider, type LlmRequest, type LlmResult } from "./provider";

export const DEFAULT_DEADLINE_MS = 20_000;

const RETRIABLE = (code: LlmErrorCode) =>
  code === "timeout" || code === "network" || code === "rate_limited" || /^http_5\d\d$/.test(code);

/* Failures that say the provider is unhealthy (and so count towards opening the breaker). */
const PROVIDER_FAILURE = RETRIABLE;

export class CircuitBreaker {
  private failures: number[] = [];
  private openedAt: number | null = null;
  private trialInFlight = false;
  readonly threshold: number;
  readonly windowMs: number;
  readonly openMs: number;
  private readonly clock: () => number;

  constructor(options: { threshold?: number; windowMs?: number; openMs?: number; clock?: () => number } = {}) {
    this.threshold = options.threshold ?? 5;
    this.windowMs = options.windowMs ?? 60_000;
    this.openMs = options.openMs ?? 30_000;
    this.clock = options.clock ?? Date.now;
  }

  get state(): "closed" | "open" | "half_open" {
    if (this.openedAt === null) return "closed";
    return this.clock() - this.openedAt >= this.openMs ? "half_open" : "open";
  }

  /* Throws circuit_open when calls aren't allowed. In half-open, lets exactly one trial through. */
  admit(): void {
    const state = this.state;
    if (state === "closed") return;
    if (state === "half_open" && !this.trialInFlight) {
      this.trialInFlight = true;
      return;
    }
    throw new LlmError("circuit_open");
  }

  success(): void {
    this.failures = [];
    this.openedAt = null;
    this.trialInFlight = false;
  }

  failure(): void {
    const now = this.clock();
    if (this.trialInFlight) {
      // The half-open trial failed: open again for a full period.
      this.trialInFlight = false;
      this.openedAt = now;
      return;
    }
    this.failures = this.failures.filter((t) => now - t < this.windowMs);
    this.failures.push(now);
    if (this.failures.length >= this.threshold) this.openedAt = now;
  }

  /* A non-provider failure ends a half-open trial without changing the counts. */
  release(): void {
    this.trialInFlight = false;
  }
}

export type ResilienceOptions = {
  deadlineMs?: number;
  breaker?: CircuitBreaker;
  /* Plan 91: false means one attempt only. Default: one retry. */
  retry?: boolean;
  clock?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function withResilience(inner: LlmProvider, options: ResilienceOptions = {}): LlmProvider {
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const clock = options.clock ?? Date.now;
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? realSleep;
  const breaker = options.breaker ?? new CircuitBreaker({ clock });

  async function attempt(req: LlmRequest, remainingMs: number): Promise<LlmResult> {
    breaker.admit();
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(Math.max(1, remainingMs))]);
    try {
      const result = await inner.complete({ ...req, signal });
      breaker.success();
      return result;
    } catch (error) {
      if (isLlmError(error) && PROVIDER_FAILURE(error.code)) breaker.failure();
      else breaker.release();
      throw error;
    }
  }

  return {
    id: inner.id,
    model: inner.model,
    caps: inner.caps,
    async complete(req) {
      const started = clock();
      const remaining = () => deadlineMs - (clock() - started);
      try {
        return { ...(await attempt(req, remaining())), retries: 0 };
      } catch (error) {
        if (options.retry === false || !isLlmError(error) || !RETRIABLE(error.code) || req.signal.aborted) throw error;
        const wait = 300 + Math.floor(random() * 500);
        if (remaining() - wait <= 0) throw error;
        await sleep(wait);
        if (remaining() <= 0) throw new LlmError("timeout");
        return { ...(await attempt(req, remaining())), retries: 1 };
      }
    },
  };
}
