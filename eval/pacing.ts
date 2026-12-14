/* Eval-only pacing for rate-limited keys such as a free Cohere trial key (added 2026-12-13, after a
trial-key run hit HTTP 429 and the breaker then failed the rest of the run with circuit_open).

The eval CLI uses this only with --per-minute. The live server never uses it. Behaviour:
- Pacing is per model call, not per case. One case can make up to 4 calls per user turn, plus a repair,
  so pacing by case would still burst. Calls start at least 60 000 / perMinute ms apart.
- Calls run one at a time. A queue serialises them, even if a caller sends several at once.
- A rate limit (HTTP 429) gets a cool-down, not a fast retry: wait cooldownMs (60 s by default), then
  try once more. A second 429 in a row stops the run with an EvalBudgetStop. The case in progress is
  dropped, never scored half-done, and the report says why it stopped. Nothing keeps calling a
  limited key.
- With pacing, the CLI does not wrap the adapter in withResilience. That retries a 429 after under a
  second and feeds the circuit breaker, which is right for the live app but turns one 429 into a
  failed run here. Other provider errors (timeout, network, 5xx) are recorded on that case as before.
- Each call gets a fresh abort timeout once its wait is over. The simulator's own timeout starts
  before the wait, so it could run out while the call was only queued.
clock and sleep are injected so tests run without real waiting. */
import { isLlmError, type LlmProvider, type LlmRequest, type LlmResult } from "../src/services/llm/provider";
import { CALL_TIMEOUT_MS, EvalBudgetStop } from "./simulator";

export const RATE_LIMIT_COOLDOWN_MS = 60_000;

export type PacingOptions = {
  perMinute: number;
  cooldownMs?: number;
  callTimeoutMs?: number;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export type PacingStats = { perMinute: number; calls: number; rateLimited: number; waitedMs: number };

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function withPacing(inner: LlmProvider, options: PacingOptions) {
  const { perMinute } = options;
  if (!Number.isFinite(perMinute) || perMinute <= 0) throw new Error("--per-minute must be a positive number");
  const intervalMs = Math.ceil(60_000 / perMinute);
  const cooldownMs = options.cooldownMs ?? RATE_LIMIT_COOLDOWN_MS;
  const callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;
  const clock = options.clock ?? Date.now;
  const sleep = options.sleep ?? realSleep;

  let nextStart = -Infinity; // earliest moment the next call may start
  let queue: Promise<unknown> = Promise.resolve();
  let stopped: string | null = null;
  let inFlight = 0;
  const stats: PacingStats = { perMinute, calls: 0, rateLimited: 0, waitedMs: 0 };

  async function paced(req: LlmRequest): Promise<LlmResult> {
    const wait = nextStart - clock();
    if (wait > 0) {
      stats.waitedMs += wait;
      await sleep(wait);
    }
    nextStart = clock() + intervalMs;
    stats.calls += 1;
    inFlight += 1;
    try {
      return await inner.complete({ ...req, signal: AbortSignal.timeout(callTimeoutMs) });
    } finally {
      inFlight -= 1;
    }
  }

  async function run(req: LlmRequest): Promise<LlmResult> {
    if (stopped) throw new EvalBudgetStop(stopped);
    try {
      return await paced(req);
    } catch (error) {
      if (!isLlmError(error) || error.code !== "rate_limited") throw error;
      stats.rateLimited += 1;
      nextStart = Math.max(nextStart, clock() + cooldownMs);
    }
    try {
      return await paced(req);
    } catch (error) {
      if (!isLlmError(error) || error.code !== "rate_limited") throw error;
      stats.rateLimited += 1;
      stopped = `provider rate limit: still limited after a ${Math.round(cooldownMs / 1000)} s cool-down; try a lower --per-minute or check the key's limits`;
      throw new EvalBudgetStop(stopped);
    }
  }

  const provider: LlmProvider = {
    id: inner.id,
    model: inner.model,
    caps: inner.caps,
    complete(req: LlmRequest) {
      const result = queue.then(() => run(req));
      queue = result.catch(() => undefined);
      return result;
    },
  };
  return { provider, stats: (): PacingStats => ({ ...stats }), inFlight: () => inFlight };
}
