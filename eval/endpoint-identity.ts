/* Plan 70b-2: which model a dedicated Hugging Face Inference Endpoint really serves.

A dedicated endpoint (vLLM's OpenAI-compatible server) answers GET /v1/models with the served model:
`id` (the name to send as `model`), `root` (the repo or local path it was loaded from) and, on vLLM,
`max_model_len`. On HF endpoints the weights are often mounted at a local path such as /repository,
so `root` can't always prove the repo; then the repo + revision you confirmed on the endpoint's page
(--expect-repo, --expect-revision) are what the report records. hf:verify refuses to probe when the
endpoint visibly serves something else. Pure functions, unit-tested. */

export type ServedModel = { id: string; root: string | null; maxModelLen: number | null };

export function parseServedModels(json: unknown): ServedModel[] {
  const data = (json as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  return data
    .filter((m): m is Record<string, unknown> => typeof m === "object" && m !== null && typeof (m as { id?: unknown }).id === "string")
    .map((m) => ({
      id: m.id as string,
      root: typeof m.root === "string" ? m.root : null,
      maxModelLen: typeof m.max_model_len === "number" ? m.max_model_len : null,
    }));
}

const REPO_ID = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
export const REVISION_SHA = /^[0-9a-f]{40}$/;

/* "verified": the endpoint itself names expectRepo. "unverifiable": it names only a local path, so the
UI confirmation stands. */
export type Identity = { served: ServedModel; repoSeen: string | null; check: "verified" | "unverifiable" };

/* Why probing must not go ahead, or the identity found. */
export function endpointIdentity(served: ServedModel[], model: string, expectRepo: string): { problem: string } | Identity {
  if (!REPO_ID.test(expectRepo)) return { problem: "--expect-repo must be a repo id such as Qwen/Qwen3-8B" };
  if (served.length === 0) return { problem: "the endpoint lists no served model at /models" };
  if (served.length > 1) return { problem: `the endpoint serves ${served.length} models; expected exactly one` };
  const only = served[0]!;
  if (only.id !== model) return { problem: `--model must be the served id "${only.id}"` };
  const repoSeen = [only.root, only.id].find((v): v is string => v !== null && REPO_ID.test(v)) ?? null;
  if (repoSeen !== null && repoSeen !== expectRepo) return { problem: `the endpoint serves ${repoSeen}, not ${expectRepo}` };
  return { served: only, repoSeen, check: repoSeen === null ? "unverifiable" : "verified" };
}
