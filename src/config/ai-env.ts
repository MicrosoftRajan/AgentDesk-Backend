/* Plan 100: whether the AI is on. Qwen on this computer (llama-server) is the only language model, for staff,
patients and doctors alike.

LOCAL_LLM_URL set: on. Not set: off, the AI routes answer 503 and everything else works, as with ASR_URL.

Without LOCAL_LLM_REAL_DATA it is for development with made-up data. The server refuses to start with it in production, with a database that
isn't on this computer (the hosted one holds real records), and next to whisper-server on a computer with under
16 GB, which can't hold both models. A tunnel to another machine can't be recognised here, so don't point one at
real data.

LOCAL_LLM_REAL_DATA=1 (plan 101, approved by the owner): the hosted database and the production image are accepted,
for staff and doctors. It doesn't touch the locks in services/llm/select.ts, so drafts still can't be sent.

LOCAL_LLM_REAL_DATA_PATIENTS=1 (plan 102, approved by the owner for trying it on their own Mac): patients' assistant
may be on as well. Without it the server refuses to start with both, because that assistant hasn't passed its blind
safety test. Their drafts still can't be confirmed.

AI_TEST_UNLOCK=1 (plan 104, approved by the owner): opens those locks and doctors' questions, and allows Whisper next
to Qwen on a small computer. Only for `npm run dev:local-ai -- --all --unlock`: the server refuses to start with it
unless the database is the throwaway one, on this computer and named agentdesk_local.

AI_MANAGED_MODELS=1 (plan 105): the server starts and stops Whisper and Qwen itself and never has both loaded, so the
16 GB rule doesn't apply. Set by `npm run dev:local-ai`. Made-up data on this computer only. */
import { totalmem } from "node:os";
import { EnvValidationError } from "./env";
import { parseLocalLlmEnv, type LocalLlmEnv } from "./local-llm-env";

export type AiEnv = { local: LocalLlmEnv; realData: boolean; realPatients: boolean; testUnlock: boolean; managed?: { idleMs: number } } | { local: undefined; realData: false };

/* With 16 GB, Whisper and Qwen may both be loaded; they still take turns (services/llm/one-at-a-time.ts).
The limit is 15 because Linux reports a little less than what is built in. */
export const BOTH_MODELS_MIN_BYTES = 15 * 1024 ** 3;

/* Plan 105: where AgentDesk-AI's start scripts listen. */
const MANAGED_URLS = { LOCAL_LLM_URL: "http://127.0.0.1:8080", ASR_URL: "http://127.0.0.1:8090" } as const;
export const MODEL_IDLE_SECONDS = 60;

/* Settings of the hosted providers that were removed, and of the choice between them. Ignored. */
const REMOVED = /^(?:AI_PROVIDER|AI_(?:STAFF|PATIENT|DOCTOR)_PROVIDER|COHERE_[A-Z_]+|HF_[A-Z_]+)$/;

/* 127.0.0.1 or [::1], as written. "localhost" can be pointed elsewhere by a hosts file, and pg lets a
"host" parameter replace the address. */
function isOnThisComputer(databaseUrl: string | undefined): boolean {
  if (databaseUrl === undefined || !URL.canParse(databaseUrl)) return false;
  const url = new URL(databaseUrl);
  const params = [...url.searchParams.keys()].map((k) => k.toLowerCase());
  return (url.hostname === "127.0.0.1" || url.hostname === "[::1]") && !params.some((k) => k.startsWith("host"));
}

/* The throwaway database of scripts/dev-local-ai.ts. No parameters at all: none could then change where it points. */
export const TEST_DATABASE = "agentdesk_local";
function isTestDatabase(databaseUrl: string | undefined): boolean {
  if (databaseUrl === undefined || !isOnThisComputer(databaseUrl)) return false;
  const { pathname, search } = new URL(databaseUrl);
  return pathname === `/${TEST_DATABASE}` && search === "";
}

type Source = Record<string, string | undefined>;

/* Messages name the setting, never its value. */
export function parseAiEnv(source: Source, memoryBytes: number = totalmem()): AiEnv {
  const read = (name: string) => source[name]?.trim() || undefined;
  if (read("LOCAL_LLM_URL") === undefined) return { local: undefined, realData: false };

  const issues: string[] = [];
  const realData = read("LOCAL_LLM_REAL_DATA") === "1";
  const testUnlock = read("AI_TEST_UNLOCK") === "1";
  const patientsAllowed = read("LOCAL_LLM_REAL_DATA_PATIENTS") === "1";
  if (testUnlock && realData) issues.push("AI_TEST_UNLOCK can't be used with LOCAL_LLM_REAL_DATA=1: it is for made-up data only");
  if (testUnlock && read("NODE_ENV") === "production") issues.push("AI_TEST_UNLOCK is refused when NODE_ENV is production");
  if (testUnlock && !isTestDatabase(read("DATABASE_URL"))) issues.push(`AI_TEST_UNLOCK needs the throwaway database ${TEST_DATABASE} on this computer: use npm run dev:local-ai -- --all --unlock`);
  if (realData && !patientsAllowed && read("AI_PATIENT_ASSISTANT") === "1") issues.push("LOCAL_LLM_REAL_DATA can't be used with AI_PATIENT_ASSISTANT=1: patients' assistant hasn't passed its tests (LOCAL_LLM_REAL_DATA_PATIENTS=1 allows trying it on this computer)");
  if (!realData && read("NODE_ENV") === "production") issues.push("LOCAL_LLM_URL is for development only and is refused when NODE_ENV is production");
  const isManaged = read("AI_MANAGED_MODELS") === "1";
  const idle = read("AI_MODEL_IDLE_SECONDS") ?? String(MODEL_IDLE_SECONDS);
  if (isManaged) {
    if (realData) issues.push("AI_MANAGED_MODELS can't be used with LOCAL_LLM_REAL_DATA=1: it is for made-up data only");
    if (read("NODE_ENV") === "production") issues.push("AI_MANAGED_MODELS is refused when NODE_ENV is production");
    for (const [name, url] of Object.entries(MANAGED_URLS)) if (read(name) !== undefined && read(name) !== url) issues.push(`AI_MANAGED_MODELS needs ${name} to be ${url}`);
    if (!/^\d{1,3}$/.test(idle) || Number(idle) > 600) issues.push("AI_MODEL_IDLE_SECONDS must be a whole number from 0 to 600");
  }
  if (!testUnlock && !isManaged && read("ASR_URL") !== undefined && memoryBytes < BOTH_MODELS_MIN_BYTES) issues.push("LOCAL_LLM_URL can't be used together with ASR_URL on a computer with less than 16 GB of memory: it can't hold both models");
  if (!realData && !isOnThisComputer(read("DATABASE_URL"))) issues.push("LOCAL_LLM_URL needs a DATABASE_URL on this computer (127.0.0.1 or [::1]) with made-up data");
  let local: LocalLlmEnv | undefined;
  try {
    local = parseLocalLlmEnv(source);
  } catch (error) {
    if (!(error instanceof EnvValidationError)) throw error;
    issues.push(...error.issues);
  }
  if (issues.length > 0 || !local) throw new EnvValidationError(issues);
  return { local, realData, realPatients: realData && patientsAllowed && read("AI_PATIENT_ASSISTANT") === "1", testUnlock, ...(isManaged ? { managed: { idleMs: Number(idle) * 1000 } } : {}) };
}

/* One line for the start-up log when old settings are still there: their names, never a value. */
export function removedAiSettings(source: Source): string | null {
  const names = Object.keys(source).filter((name) => REMOVED.test(name) && source[name]?.trim()).sort();
  return names.length === 0 ? null : `[ai] ignored, no longer used: ${names.join(", ")}. Remove them, and revoke any key among them.`;
}
