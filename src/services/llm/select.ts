/* Plans 91, 98, 99 and 100: the only place that turns the AI settings into providers for staff, patients and
doctors. All of them use Qwen on this computer: one model, one queue, one circuit breaker, one health check.
There is no other provider and no fallback: when the model fails, the request fails.

Plan 104: the three constants below stay false. `unlocked` opens them for one running server, and only
config/ai-env.ts may set it, after checking that the database is the throwaway one of the local test app. */
import type { LocalLlmEnv } from "../../config/local-llm-env";
import { createLocalProvider, localHealth } from "./local.adapter";
import type { ModelManager } from "../ai-runtime/resource-manager";
import { createModelGate, MAX_WAITING, type ModelGate } from "./one-at-a-time";
import type { LlmProvider } from "./provider";
import { CircuitBreaker, withResilience } from "./resilience";

/* Plan 93, the safety lock. While it is false, a draft from the local model gets no send token and isn't
saved as a draft, so it can never become an approval card or a changed appointment. A constant and not a
setting on purpose: it may only become true in a later plan the owner approves, after every wrong-patient
case is closed. */
export const LOCAL_DRAFTS_CAN_BE_SENT = false as boolean;

/* Plan 98, the lock for patients. Theirs has to be another one: a patient's draft never had a token, the app
shows Confirm for any draft. While this is false, the app gets the sentence without the draft, so there is no
Confirm button. Also a constant on purpose: lifting it needs its own plan and the owner's approval. */
export const LOCAL_PATIENT_DRAFTS_CAN_BE_CONFIRMED = false as boolean;

/* Plan 100: a doctor's typed questions about a patient (plan 99) were built but never validated. While this is
false the route isn't there and the app hides the question box. The summary isn't affected. */
export const LOCAL_DOCTOR_QUESTIONS_ENABLED = false as boolean;

export type LocalExtraction = {
  provider: LlmProvider;
  breaker: Pick<CircuitBreaker, "state">;
  /* Plan 100: the last health check. Missing (scripts and tests): not checked. */
  healthy?: () => boolean;
  maxTokens: number;
  temperature: number;
};
export type StaffExtraction = LocalExtraction & { draftsCanBeSent: boolean };
export type PatientExtraction = LocalExtraction & { draftsCanBeConfirmed: boolean };

type Shared = { gate: ModelGate; breaker: CircuitBreaker; healthy?: () => boolean; deadlineMs?: number };

/* Plan 105: when the server loads the models itself, a message may have to wait for that too. The model still gets
no more than LOCAL_LLM_TIMEOUT_MS to answer. */
export const MANAGED_DEADLINE_MS = 60_000;
/* Leaves time to stop a model before server.ts ends the process after 10 s. */
const MANAGED_GRACE_MS = 4_000;

/* `shared` comes from the runtime below; a script that uses one of the three alone leaves it out. */
export const createStaffExtraction = (env: LocalLlmEnv, fetchImpl?: typeof fetch, shared?: Shared): StaffExtraction => ({ ...createLocal(env, "clinic", fetchImpl, shared), draftsCanBeSent: LOCAL_DRAFTS_CAN_BE_SENT });
export const createPatientExtraction = (env: LocalLlmEnv, fetchImpl?: typeof fetch, shared?: Shared): PatientExtraction => ({ ...createLocal(env, "patient", fetchImpl, shared), draftsCanBeConfirmed: LOCAL_PATIENT_DRAFTS_CAN_BE_CONFIRMED });
/* The doctor's Ask AI has no drafts and so no lock: it can only show lines of the record. */
export const createDoctorLocal = (env: LocalLlmEnv, fetchImpl?: typeof fetch, shared?: Shared): LocalExtraction => createLocal(env, "clinic", fetchImpl, shared);

function createLocal(env: LocalLlmEnv, priority: "clinic" | "patient", fetchImpl?: typeof fetch, shared: Shared = { gate: createModelGate(), breaker: new CircuitBreaker() }): LocalExtraction {
  const { maxTokens, temperature, ...settings } = env;
  const { breaker, healthy } = shared;
  /* One call per message: a second one would only double the load on a slow or busy model. */
  const provider = withResilience(shared.gate.model(createLocalProvider(settings, fetchImpl), priority), { breaker, retry: false, deadlineMs: shared.deadlineMs });
  return { provider, breaker, ...(healthy ? { healthy } : {}), maxTokens, temperature };
}

export type HealthMonitor = { start(): void; stop(): void; healthy(): boolean };
export type LocalRuntime = {
  staff: StaffExtraction;
  patients: PatientExtraction;
  doctors: LocalExtraction;
  doctorQuestions: boolean;
  /* The time one message may take, waiting and loading included. Undefined: the default. */
  turnBudgetMs?: number;
  /* Speech-to-text goes through it too, so the two models take turns. */
  gate: ModelGate;
  start(): void;
  /* Shutdown: answers whoever waits, then lets the running request finish or cancels it. */
  drain(): Promise<void>;
};

export function createLocalRuntime(env: LocalLlmEnv, options: { unlocked?: boolean; monitor: (target: { health: () => Promise<boolean> }) => HealthMonitor; fetchImpl?: typeof fetch; graceMs?: number; manager?: ModelManager }): LocalRuntime {
  const { fetchImpl, manager, unlocked = false } = options;
  const gate = createModelGate(MAX_WAITING, manager);
  const monitor = options.monitor({ health: () => localHealth(env.baseUrl, fetchImpl, env.fromDocker) });
  const shared: Shared = { gate, breaker: new CircuitBreaker(), healthy: manager ? manager.available : () => monitor.healthy(), ...(manager ? { deadlineMs: MANAGED_DEADLINE_MS } : {}) };
  return {
    staff: { ...createStaffExtraction(env, fetchImpl, shared), draftsCanBeSent: LOCAL_DRAFTS_CAN_BE_SENT || unlocked },
    patients: { ...createPatientExtraction(env, fetchImpl, shared), draftsCanBeConfirmed: LOCAL_PATIENT_DRAFTS_CAN_BE_CONFIRMED || unlocked },
    doctors: createDoctorLocal(env, fetchImpl, shared),
    doctorQuestions: LOCAL_DOCTOR_QUESTIONS_ENABLED || unlocked,
    ...(manager ? { turnBudgetMs: MANAGED_DEADLINE_MS } : {}),
    gate,
    /* A model that is loaded when it is needed has no health to ask for. */
    start: () => void (manager ?? monitor.start()),
    drain: async () => {
      monitor.stop();
      manager?.closing();
      await gate.close(options.graceMs ?? (manager ? MANAGED_GRACE_MS : undefined));
      if (manager && !(await manager.close())) throw new Error("a model couldn't be stopped");
    },
  };
}

/* For the start-up log. No setting's value. */
export const describeAi = (on: boolean, realData = false, testUnlock = false, realPatients = false): string =>
  !on
    ? "[ai] off: LOCAL_LLM_URL isn't set"
    : testUnlock
      ? "[ai] local model on, TEST UNLOCK: made-up data only; drafts can be sent and confirmed, doctors can ask questions"
      : `[ai] local model on, ${realData ? `REAL DATA allowed (LOCAL_LLM_REAL_DATA), patients' assistant ${realPatients ? "ON, not validated" : "off"}` : "development only"}: drafts can't be sent or confirmed`;
