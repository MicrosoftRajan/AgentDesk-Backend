/* Plan 91: one request at a time for a model that can only do one. At most `maxWaiting` wait; the next is
refused with "busy". A request that is cancelled or runs out of time while waiting is never sent, and is
"busy" too: that isn't the model's failure, so it doesn't count towards the circuit breaker.
The turn is passed on as soon as the call settles. The local adapter gives up a call at its deadline.

Plan 100: one gate for everything that runs a model on this computer.
- Staff and doctors go before patients, and patients can't take the last waiting place.
- Speech-to-text takes its turn here as well, so Whisper and Qwen never work at the same time. Its own queue
  sends one recording at a time, so it needs no waiting place and is never refused.
- close(): waiting and new requests are "busy" at once; the running one gets a few seconds, then is cancelled. */
import type { AsrProvider } from "../asr/provider";
import { LlmError, type LlmProvider, type LlmRequest } from "./provider";

export const MAX_WAITING = 2;
export const LLM_SHUTDOWN_GRACE_MS = 6_000;

export type Priority = "speech" | "clinic" | "patient";
const RANK: Record<Priority, number> = { speech: 0, clinic: 0, patient: 1 };

export type ModelGate = ReturnType<typeof createModelGate>;

export function createModelGate(maxWaiting: number = MAX_WAITING) {
  type Waiter = { priority: Priority; start: () => void; refuse: () => void };
  const waiting: Waiter[] = [];
  const stop = new AbortController();
  let running = false;
  let closed = false;
  let onIdle: (() => void) | undefined;

  const next = () => {
    /* The first of the best rank: the order of arrival within a rank stays. */
    const best = waiting.reduce<Waiter | undefined>((a, b) => (a && RANK[a.priority] <= RANK[b.priority] ? a : b), undefined);
    if (best) {
      waiting.splice(waiting.indexOf(best), 1);
      best.start();
      return;
    }
    running = false;
    onIdle?.();
  };

  const isFull = (priority: Priority) => {
    if (priority === "speech") return false;
    const models = waiting.filter((w) => w.priority !== "speech");
    return models.length >= maxWaiting || (priority === "patient" && maxWaiting > 1 && models.filter((w) => w.priority === "patient").length >= maxWaiting - 1);
  };

  const myTurn = (priority: Priority, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted || (closed && priority !== "speech")) return Promise.reject(new LlmError("busy"));
    if (!running) {
      running = true;
      return Promise.resolve();
    }
    if (isFull(priority)) return Promise.reject(new LlmError("busy"));
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        priority,
        start: () => {
          signal?.removeEventListener("abort", waiter.refuse);
          resolve();
        },
        refuse: () => {
          signal?.removeEventListener("abort", waiter.refuse);
          const at = waiting.indexOf(waiter);
          if (at >= 0) waiting.splice(at, 1);
          reject(new LlmError("busy"));
        },
      };
      signal?.addEventListener("abort", waiter.refuse, { once: true });
      waiting.push(waiter);
    });
  };

  return {
    model(inner: LlmProvider, priority: "clinic" | "patient" = "clinic"): LlmProvider {
      return {
        id: inner.id,
        model: inner.model,
        caps: inner.caps,
        async complete(req: LlmRequest) {
          await myTurn(priority, req.signal);
          try {
            return await inner.complete({ ...req, signal: AbortSignal.any([req.signal, stop.signal]) });
          } finally {
            next();
          }
        },
      };
    },

    /* A running transcription is never abandoned (services/asr/provider.ts), so its turn ends when it settles. */
    speech(inner: AsrProvider): AsrProvider {
      return {
        id: inner.id,
        health: () => inner.health(),
        async transcribe(request) {
          await myTurn("speech");
          try {
            return await inner.transcribe(request);
          } finally {
            next();
          }
        },
      };
    },

    /* Resolves when nothing runs any more, and at the latest just after the grace time: a transcription can't be
    cancelled, and a stuck one must not hold up the shutdown. */
    async close(graceMs: number = LLM_SHUTDOWN_GRACE_MS): Promise<void> {
      closed = true;
      for (const w of waiting.filter((x) => x.priority !== "speech")) w.refuse();
      if (!running) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        onIdle = resolve;
        timer = setTimeout(() => {
          stop.abort();
          timer = setTimeout(resolve, 500);
        }, graceMs);
      });
      clearTimeout(timer);
    },
  };
}

/* A gate for one provider alone. */
export const oneAtATime = (inner: LlmProvider, maxWaiting: number = MAX_WAITING): LlmProvider => createModelGate(maxWaiting).model(inner);
