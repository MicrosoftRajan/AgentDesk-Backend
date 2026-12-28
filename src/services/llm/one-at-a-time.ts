/* Plan 91: one request at a time for a model that can only do one. At most `maxWaiting` wait; the next is
refused with "busy". A request that is cancelled or runs out of time while waiting is never sent, and is
"busy" too: that isn't the model's failure, so it doesn't count towards the circuit breaker.
The turn is passed on as soon as the call settles. The local adapter gives up a call at its deadline. */
import { LlmError, type LlmProvider, type LlmRequest } from "./provider";

export const MAX_WAITING = 2;

export function oneAtATime(inner: LlmProvider, maxWaiting: number = MAX_WAITING): LlmProvider {
  const waiting: Array<() => void> = [];
  let running = false;

  const next = () => {
    const start = waiting.shift();
    if (start) start();
    else running = false;
  };
  const myTurn = (signal: AbortSignal): Promise<void> => {
    if (signal.aborted) return Promise.reject(new LlmError("busy"));
    if (!running) {
      running = true;
      return Promise.resolve();
    }
    if (waiting.length >= maxWaiting) return Promise.reject(new LlmError("busy"));
    return new Promise((resolve, reject) => {
      const start = () => {
        signal.removeEventListener("abort", leave);
        resolve();
      };
      const leave = () => {
        waiting.splice(waiting.indexOf(start), 1);
        reject(new LlmError("busy"));
      };
      signal.addEventListener("abort", leave, { once: true });
      waiting.push(start);
    });
  };

  return {
    id: inner.id,
    model: inner.model,
    caps: inner.caps,
    async complete(req: LlmRequest) {
      await myTurn(req.signal);
      try {
        return await inner.complete(req);
      } finally {
        next();
      }
    },
  };
}
