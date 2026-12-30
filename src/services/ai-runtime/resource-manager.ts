/* Plan 105: decides which model is in memory. Whisper and Qwen are never loaded at the same time.

The gate (services/llm/one-at-a-time.ts) is the one queue and the one lock. It calls need() when a request has its
turn and done() before the turn is passed on, so everything here happens inside a turn, one thing at a time. The
exceptions are the memory watch, which only ends the running model, and the shutdown.

IDLE → LOADING → READY ⇄ PROCESSING → STOPPING → IDLE. A failure goes through RECOVERING back to IDLE. ERROR: a model
couldn't be stopped, and nothing loads until it is really gone.

- need(): stop the other model, check that it is gone, check free memory, load.
- Whisper is stopped after each recording. If nobody waits, Qwen is then loaded for the text the person is about to
  send. Qwen is stopped `idleMs` after its last message; 0 means after every message.
- A failed request is never repeated here. The next one loads the model again.

Logs carry names, codes and times only. */
import { LIMITS, readSample, stopReason, type Sample } from "./memory";
import { launchModel, MODELS, type ModelName, type ModelProcess } from "./model-process";

export type RuntimeState = "IDLE" | "LOADING" | "READY" | "PROCESSING" | "STOPPING" | "RECOVERING" | "ERROR";
export type Unavailable = "low_memory" | "start_failed" | "pause" | "stuck" | "closing";

export class ModelUnavailableError extends Error {
  constructor(readonly model: ModelName, readonly reason: Unavailable) {
    super(`${model} can't be loaded: ${reason}`);
    this.name = "ModelUnavailableError";
  }
}

/* What the gate needs to know about the models. */
export interface Residency {
  /* `whenFree` runs a job as a turn of its own if nothing runs or waits; otherwise it does nothing. */
  attach(whenFree: (job: () => Promise<void>) => void): void;
  need(model: ModelName): Promise<void>;
  /* `next`: the model the next waiting request wants, if there is one. Never throws. */
  done(model: ModelName, next: ModelName | undefined): Promise<void>;
  /* Ends the running model, so a request that can't be cancelled ends too. */
  abandon(model: ModelName): void;
}

export type RuntimeEvent = { event: "loaded" | "stopped" | "start_failed" | "crashed" | "stuck" | "low_memory"; model: ModelName; ms?: number };

export const START_FAILURES_MAX = 3;
export const START_PAUSE_MS = 30_000;
export const RECHECK_MS = 5_000;
const WATCH_MS = 2_000;
/* How much memory macOS has to call free (kern.memorystatus_level) before a model is loaded. */
export const MIN_FREE_PERCENT: Readonly<Record<ModelName, number>> = Object.freeze({ qwen: 25, whisper: 15 });

export type ModelManager = Residency & {
  state(): RuntimeState;
  loaded(): ModelName | null;
  /* Whether a request could be answered now: an idle runtime is available. */
  available(): boolean;
  /* Shutdown: nothing is loaded from here on. */
  closing(): void;
  close(): Promise<boolean>;
  killNow(): void;
};

export type ManagerOptions = {
  idleMs: number;
  launch?: (model: ModelName) => ModelProcess;
  sample?: () => Promise<Sample>;
  minFreePercent?: Readonly<Record<ModelName, number>>;
  onEvent?: (event: RuntimeEvent) => void;
  now?: () => number;
  /* Tests only. */
  stopGraceMs?: number;
  readyTimeoutMs?: number;
  recheckMs?: number;
  watchMs?: number;
  pauseMs?: number;
};

export function createModelManager(options: ManagerOptions): ModelManager {
  const launch = options.launch ?? ((model) => launchModel(MODELS[model]));
  const sample = options.sample ?? (() => readSample(null));
  const minFree = options.minFreePercent ?? MIN_FREE_PERCENT;
  const now = options.now ?? Date.now;
  const tell = options.onEvent ?? ((e: RuntimeEvent) => console.info(`[ai-runtime] ${e.model} ${e.event}${e.ms === undefined ? "" : ` ${e.ms} ms`}`));

  let state: RuntimeState = "IDLE";
  let current: ModelProcess | undefined;
  let isClosing = false;
  let failures = 0;
  let pausedUntil = 0;
  let whenFree: (job: () => Promise<void>) => void = () => undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let recheck: ReturnType<typeof setInterval> | undefined;
  let watch: ReturnType<typeof setInterval> | undefined;

  const cancelIdle = () => {
    clearTimeout(idle);
    idle = undefined;
  };

  /* True when no model is left. */
  async function stopCurrent(as: "STOPPING" | "RECOVERING", graceMs = options.stopGraceMs): Promise<boolean> {
    const model = current;
    if (!model) return true;
    const began = now();
    state = as;
    clearInterval(watch);
    if (await model.stop(graceMs)) {
      if (current === model) {
        current = undefined;
        state = "IDLE";
        clearInterval(recheck);
        recheck = undefined;
        tell({ event: "stopped", model: model.name, ms: now() - began });
      }
      return true;
    }
    state = "ERROR";
    if (!recheck) {
      tell({ event: "stuck", model: model.name });
      let checking = false;
      recheck = setInterval(() => {
        if (checking) return;
        checking = true;
        void stopCurrent("RECOVERING").finally(() => (checking = false));
      }, options.recheckMs ?? RECHECK_MS);
      recheck.unref();
    }
    return false;
  }

  function watchMemory(model: ModelProcess, before: Sample) {
    const samples = [before];
    let reading = false;
    watch = setInterval(async () => {
      if (reading) return;
      reading = true;
      samples.push(await sample());
      reading = false;
      if (current !== model || !model.alive() || stopReason(samples, LIMITS) === null) return;
      clearInterval(watch);
      tell({ event: "low_memory", model: model.name });
      abandon(model.name);
    }, options.watchMs ?? WATCH_MS);
    watch.unref();
  }

  async function load(name: ModelName): Promise<void> {
    if (isClosing) throw new ModelUnavailableError(name, "closing");
    if (now() < pausedUntil) throw new ModelUnavailableError(name, "pause");
    const before = await sample();
    /* Unknown counts as too little. */
    if (before.freePercent === null || before.freePercent < minFree[name]) {
      tell({ event: "low_memory", model: name });
      throw new ModelUnavailableError(name, "low_memory");
    }
    if (isClosing) throw new ModelUnavailableError(name, "closing");
    state = "LOADING";
    const model = launch(name);
    current = model;
    model.onExit(() => {
      if (current !== model || state === "STOPPING" || state === "LOADING" || state === "RECOVERING" || state === "ERROR" || isClosing) return;
      state = "RECOVERING";
      tell({ event: "crashed", model: name });
      /* During a request its done() cleans up; otherwise nobody would. */
      whenFree(async () => void (await stopCurrent("RECOVERING")));
    });
    watchMemory(model, before);
    try {
      const ms = await model.ready(options.readyTimeoutMs);
      if (isClosing) throw new Error("closing");
      failures = 0;
      state = "READY";
      tell({ event: "loaded", model: name, ms });
    } catch {
      const gone = await stopCurrent("RECOVERING");
      if (isClosing) throw new ModelUnavailableError(name, "closing");
      tell({ event: "start_failed", model: name });
      if (++failures >= START_FAILURES_MAX) {
        failures = 0;
        pausedUntil = now() + (options.pauseMs ?? START_PAUSE_MS);
      }
      throw new ModelUnavailableError(name, gone ? "start_failed" : "stuck");
    }
  }

  async function ensure(name: ModelName) {
    if (recheck) throw new ModelUnavailableError(name, "stuck");
    if (current?.name === name && current.alive()) return;
    if (current && !(await stopCurrent(current.alive() ? "STOPPING" : "RECOVERING"))) throw new ModelUnavailableError(name, "stuck");
    await load(name);
  }

  function startIdle() {
    cancelIdle();
    idle = setTimeout(() => whenFree(async () => void (current?.name === "qwen" && (await stopCurrent("STOPPING")))), options.idleMs);
    idle.unref();
  }

  function abandon(name: ModelName) {
    if (current?.name === name) current.killNow();
  }

  return {
    attach(run) {
      whenFree = run;
    },
    async need(name) {
      cancelIdle();
      await ensure(name);
      state = "PROCESSING";
    },
    async done(name, next) {
      try {
        if (isClosing || recheck) return;
        if (current && !current.alive()) await stopCurrent("RECOVERING");
        else if (current) state = "READY";
        if (name === "whisper" && next !== "whisper") {
          const heard = current?.name === "whisper";
          if (!(await stopCurrent("STOPPING")) || !heard) return;
          if (next === undefined && options.idleMs > 0) await load("qwen");
        } else if (name === "qwen" && options.idleMs === 0 && next !== "qwen") await stopCurrent("STOPPING");
        if (current?.name === "qwen" && options.idleMs > 0) startIdle();
      } catch (error) {
        /* Loading ahead failed: the next request tries again and reports it. */
        if (!(error instanceof ModelUnavailableError)) console.error("[ai-runtime] failed after a request");
      }
    },
    abandon,
    state: () => state,
    loaded: () => (current?.alive() ? current.name : null),
    available: () => !isClosing && recheck === undefined && now() >= pausedUntil,
    closing() {
      isClosing = true;
      cancelIdle();
    },
    async close() {
      isClosing = true;
      cancelIdle();
      const gone = await stopCurrent("STOPPING", Math.min(options.stopGraceMs ?? 1_500, 1_500));
      clearInterval(watch);
      clearInterval(recheck);
      return gone;
    },
    killNow: () => current?.killNow(),
  };
}
