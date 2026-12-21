/* Plan 79, Stage 5: whether whisper-server is up, for GET /api/v1/asr/status.

- one /health probe at a time, every `intervalMs` (30 s), and once at start;
- healthy only when the last probe answered true within `answerWindowMs` (3 s);
- a probe that is slower than that marks the runtime unhealthy, but it is NEVER aborted (plan 79
  rule: the backend never abandons a whisper-server connection), and no new probe starts until it
  answers. A hung runtime therefore gets at most one /health request from this process;
- starts unhealthy until the first probe answers. */
import type { AsrProvider } from "../../services/asr/provider";

export const ASR_HEALTH_INTERVAL_MS = 30_000;
export const ASR_HEALTH_ANSWER_MS = 3_000;

export type AsrHealthMonitor = { start(): void; stop(): void; healthy(): boolean };

export function createAsrHealthMonitor(options: {
  provider?: Pick<AsrProvider, "health">;
  intervalMs?: number;
  answerWindowMs?: number;
  now?: () => number;
}): AsrHealthMonitor {
  const intervalMs = options.intervalMs ?? ASR_HEALTH_INTERVAL_MS;
  const answerWindowMs = options.answerWindowMs ?? ASR_HEALTH_ANSWER_MS;
  const now = options.now ?? Date.now;
  let healthy = false;
  let inFlight = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  function probe() {
    const provider = options.provider;
    if (!provider || inFlight) return;
    inFlight = true;
    const startedAt = now();
    const slow = setTimeout(() => {
      healthy = false;
    }, answerWindowMs);
    slow.unref();
    // health() never throws (provider contract); the catch is a second guard.
    provider
      .health()
      .catch(() => false)
      .then((ok) => {
        clearTimeout(slow);
        inFlight = false;
        healthy = ok && now() - startedAt <= answerWindowMs;
      });
  }

  return {
    start() {
      if (timer) return;
      probe();
      timer = setInterval(probe, intervalMs);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      healthy = false;
    },
    healthy: () => healthy,
  };
}
