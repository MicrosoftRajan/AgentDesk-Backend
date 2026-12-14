/* Plan 70b: settings for the provider-neutral LLM layer (services/llm).

Kept apart from parseEnv (config/env.ts, unchanged) so the eval harness and hf:verify can read them
without a database, and so nothing in the running server changes in 70b.

Cohere stays the default. Until a later, explicitly approved phase changes this file, AI_PROVIDER can
only be `cohere`: switching providers takes a reviewed code change, not an env edit. The HF_* settings
are read only by the eval harness and hf:verify. */
import { DEFAULT_COHERE_MODEL } from "../services/cohere";
import { HF_ROUTER_URL, isRouterUrl, modelIdOf, pinningProblem } from "../services/llm/huggingface.adapter";
import type { Capabilities } from "../services/llm/provider";
import { EnvValidationError } from "./env";

export const SUPPORTED_AI_PROVIDERS = ["cohere"] as const;
export const HF_CAPABILITY_NAMES = ["tools", "json_schema", "json_object", "thinking_control"] as const;
type CapabilityName = (typeof HF_CAPABILITY_NAMES)[number];

/* Models the router did not serve when last checked (router /v1/models, 2026-12-13). They are refused
for the router unless hf:verify has just shown a live provider and passes allowUnlistedModel. */
export const ROUTER_UNSERVED_MODELS = ["Qwen/Qwen3-8B"] as const;

export type HfSettings = Readonly<{ token: string; baseUrl: string; model: string; caps: Capabilities }>;

export type LlmEnv = Readonly<{
  AI_PROVIDER: (typeof SUPPORTED_AI_PROVIDERS)[number];
  COHERE_API_KEY: string | undefined;
  COHERE_MODEL: string;
  /* Set only when HF_TOKEN and HF_MODEL are both given. */
  HF: HfSettings | undefined;
}>;

type Source = Record<string, string | undefined>;

export function parseCapabilities(raw: string | undefined): { caps: Capabilities; unknown: string[] } {
  const names = (raw ?? "json_object")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const unknown = names.filter((n) => !(HF_CAPABILITY_NAMES as readonly string[]).includes(n));
  const has = (n: CapabilityName) => names.includes(n);
  return {
    caps: { tools: has("tools"), jsonSchema: has("json_schema"), jsonObject: has("json_object"), thinkingControl: has("thinking_control") },
    unknown,
  };
}

export function parseLlmEnv(source: Source, options: { allowUnlistedModel?: boolean } = {}): LlmEnv {
  const issues: string[] = [];
  const read = (name: string): string | undefined => {
    const value = source[name]?.trim();
    return value ? value : undefined;
  };

  const provider = read("AI_PROVIDER") ?? "cohere";
  if (!(SUPPORTED_AI_PROVIDERS as readonly string[]).includes(provider)) {
    issues.push("AI_PROVIDER must be cohere: changing the AI provider needs an approved plan (Cohere stays the default)");
  }

  const COHERE_API_KEY = read("COHERE_API_KEY");
  if (COHERE_API_KEY !== undefined && /\s/.test(COHERE_API_KEY)) issues.push("COHERE_API_KEY must not contain spaces");
  const COHERE_MODEL = read("COHERE_MODEL") ?? DEFAULT_COHERE_MODEL;
  if (!/^[A-Za-z0-9._:-]{1,100}$/.test(COHERE_MODEL)) issues.push("COHERE_MODEL must be a model name such as command-a-03-2025");

  const token = read("HF_TOKEN");
  const model = read("HF_MODEL");
  const baseUrl = (read("HF_BASE_URL") ?? HF_ROUTER_URL).replace(/\/+$/, "");
  if (token !== undefined && /\s/.test(token)) issues.push("HF_TOKEN must not contain spaces");
  if ((token === undefined) !== (model === undefined)) issues.push("HF_TOKEN and HF_MODEL must be set together");
  if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[A-Za-z0-9._~/-]*)?$/.test(baseUrl)) {
    issues.push("HF_BASE_URL must be an https:// URL, e.g. https://router.huggingface.co/v1");
  }
  if (model !== undefined) {
    const problem = pinningProblem(baseUrl, model);
    if (problem) issues.push(problem);
    if (isRouterUrl(baseUrl) && (ROUTER_UNSERVED_MODELS as readonly string[]).includes(modelIdOf(model)) && !options.allowUnlistedModel) {
      issues.push(
        `${modelIdOf(model)} was not served by any Hugging Face Inference Provider when last checked. Run npm run hf:verify first, or use a dedicated endpoint (HF_BASE_URL)`,
      );
    }
  }
  const { caps, unknown } = parseCapabilities(read("HF_CAPABILITIES"));
  if (unknown.length > 0) issues.push(`HF_CAPABILITIES may only list ${HF_CAPABILITY_NAMES.join(", ")}`);
  if (!caps.tools && !caps.jsonSchema && !caps.jsonObject) issues.push("HF_CAPABILITIES must include tools, json_schema or json_object");

  if (issues.length > 0) throw new EnvValidationError(issues);

  return Object.freeze({
    AI_PROVIDER: "cohere" as const,
    COHERE_API_KEY,
    COHERE_MODEL,
    HF: token !== undefined && model !== undefined ? Object.freeze({ token, baseUrl, model, caps }) : undefined,
  });
}
