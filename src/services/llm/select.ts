/* Plan 91: the only place that turns AI_STAFF_PROVIDER into a provider. There is no fallback: when the
local model fails, nothing is sent to Cohere. */
import type { StaffProviderEnv } from "../../config/staff-provider-env";
import { createLocalProvider } from "./local.adapter";
import { oneAtATime } from "./one-at-a-time";
import type { LlmProvider } from "./provider";
import { CircuitBreaker, withResilience } from "./resilience";

/* Plan 93, the safety lock. While it is false, a draft from the local model gets no send token and isn't
saved as a draft, so it can never become an approval card or a changed appointment. A constant and not a
setting on purpose: it may only become true in a later plan the owner approves, after every wrong-patient
case is closed. */
export const LOCAL_DRAFTS_CAN_BE_SENT = false as boolean;

export type StaffExtraction = {
  provider: LlmProvider;
  breaker: Pick<CircuitBreaker, "state">;
  maxTokens: number;
  temperature: number;
  draftsCanBeSent: boolean;
};

/* Undefined for Cohere: the staff assistant then works exactly as before. */
export function createStaffExtraction(env: StaffProviderEnv, fetchImpl?: typeof fetch): StaffExtraction | undefined {
  if (env.provider === "cohere") return undefined;
  const { maxTokens, temperature, ...settings } = env.local;
  const breaker = new CircuitBreaker();
  /* One call per message: a second one would only double the load on a slow or busy model. */
  const provider = withResilience(oneAtATime(createLocalProvider(settings, fetchImpl)), { breaker, retry: false });
  return { provider, breaker, maxTokens, temperature, draftsCanBeSent: LOCAL_DRAFTS_CAN_BE_SENT };
}

/* For the start-up log: features and provider names, no setting's value. */
export const describeProviders = (env: StaffProviderEnv, cohere: boolean): string => {
  const off = cohere ? "cohere" : "off";
  return `[ai] staff assistant: ${env.provider === "local" ? "local (development only, drafts can't be sent)" : off}; patient assistant: ${off}; doctor summary: ${off}`;
};
