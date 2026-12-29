/* Plan 100: whether the AI is on. Qwen on this computer (llama-server) is the only language model, for staff,
patients and doctors alike.

LOCAL_LLM_URL set: on. Not set: off, the AI routes answer 503 and everything else works, as with ASR_URL.

Without LOCAL_LLM_REAL_DATA it is for development with made-up data. The server refuses to start with it in production, with a database that
isn't on this computer (the hosted one holds real records), and next to whisper-server on a computer with under
16 GB, which can't hold both models. A tunnel to another machine can't be recognised here, so don't point one at
real data.

LOCAL_LLM_REAL_DATA=1 (plan 101, approved by the owner): the hosted database and the production image are accepted,
for staff and doctors. Not for patients: the server refuses to start with their assistant on. It doesn't touch the
locks in services/llm/select.ts, so drafts still can't be sent. */
import { totalmem } from "node:os";
import { EnvValidationError } from "./env";
import { parseLocalLlmEnv, type LocalLlmEnv } from "./local-llm-env";

export type AiEnv = { local: LocalLlmEnv; realData: boolean } | { local: undefined; realData: false };

/* With 16 GB, Whisper and Qwen may both be loaded; they still take turns (services/llm/one-at-a-time.ts).
The limit is 15 because Linux reports a little less than what is built in. */
export const BOTH_MODELS_MIN_BYTES = 15 * 1024 ** 3;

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

type Source = Record<string, string | undefined>;

/* Messages name the setting, never its value. */
export function parseAiEnv(source: Source, memoryBytes: number = totalmem()): AiEnv {
  const read = (name: string) => source[name]?.trim() || undefined;
  if (read("LOCAL_LLM_URL") === undefined) return { local: undefined, realData: false };

  const issues: string[] = [];
  const realData = read("LOCAL_LLM_REAL_DATA") === "1";
  if (realData && read("AI_PATIENT_ASSISTANT") === "1") issues.push("LOCAL_LLM_REAL_DATA can't be used with AI_PATIENT_ASSISTANT=1: patients' assistant hasn't passed its tests");
  if (!realData && read("NODE_ENV") === "production") issues.push("LOCAL_LLM_URL is for development only and is refused when NODE_ENV is production");
  if (read("ASR_URL") !== undefined && memoryBytes < BOTH_MODELS_MIN_BYTES) issues.push("LOCAL_LLM_URL can't be used together with ASR_URL on a computer with less than 16 GB of memory: it can't hold both models");
  if (!realData && !isOnThisComputer(read("DATABASE_URL"))) issues.push("LOCAL_LLM_URL needs a DATABASE_URL on this computer (127.0.0.1 or [::1]) with made-up data");
  let local: LocalLlmEnv | undefined;
  try {
    local = parseLocalLlmEnv(source);
  } catch (error) {
    if (!(error instanceof EnvValidationError)) throw error;
    issues.push(...error.issues);
  }
  if (issues.length > 0 || !local) throw new EnvValidationError(issues);
  return { local, realData };
}

/* One line for the start-up log when old settings are still there: their names, never a value. */
export function removedAiSettings(source: Source): string | null {
  const names = Object.keys(source).filter((name) => REMOVED.test(name) && source[name]?.trim()).sort();
  return names.length === 0 ? null : `[ai] ignored, no longer used: ${names.join(", ")}. Remove them, and revoke any key among them.`;
}
