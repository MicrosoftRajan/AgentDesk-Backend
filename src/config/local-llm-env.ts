/* Plan 88: settings for the local llama-server. Read only by code that explicitly wants the local model
(staff-provider-env.ts with AI_STAFF_PROVIDER=local, and the benchmark), so the app starts without them.

Patient words go to this address, so it has to be this computer: 127.0.0.1 or [::1], nothing else. Not
"localhost" either, which a hosts file can point elsewhere. Docker or another machine needs a new,
approved plan. */
import { parseCapabilities } from "./llm-env";
import { EnvValidationError } from "./env";
import { localUrlProblem, type LocalLlmSettings } from "../services/llm/local.adapter";

export const LOCAL_LLM_DEFAULTS = Object.freeze({ timeoutMs: 20_000, maxTokens: 400, temperature: 0, capabilities: "json_object" });

type Source = Record<string, string | undefined>;
export type LocalLlmEnv = Readonly<LocalLlmSettings & { maxTokens: number; temperature: number }>;

/* Messages name the setting, never its value. */
export function parseLocalLlmEnv(source: Source): LocalLlmEnv {
  const issues: string[] = [];
  const read = (name: string) => source[name]?.trim() || undefined;
  const number = (name: string, fallback: number, min: number, max: number, whole: boolean): number => {
    const raw = read(name);
    if (raw === undefined) return fallback;
    const value = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN;
    if (!(value >= min && value <= max) || (whole && !Number.isInteger(value))) {
      issues.push(`${name} must be a ${whole ? "whole " : ""}number from ${min} to ${max}`);
      return fallback;
    }
    return value;
  };

  const baseUrl = read("LOCAL_LLM_URL");
  if (baseUrl === undefined) issues.push("LOCAL_LLM_URL is required, e.g. http://127.0.0.1:8080");
  else {
    const problem = localUrlProblem(baseUrl);
    if (problem) issues.push(problem);
  }
  const model = read("LOCAL_LLM_MODEL");
  if (model === undefined || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(model)) issues.push("LOCAL_LLM_MODEL must be a model name such as qwen3-4b, not a path");

  const { caps, unknown } = parseCapabilities(read("LOCAL_LLM_CAPABILITIES") ?? LOCAL_LLM_DEFAULTS.capabilities);
  if (unknown.length > 0 || caps.tools) issues.push("LOCAL_LLM_CAPABILITIES may only list json_schema, json_object, thinking_control");
  if (!caps.jsonSchema && !caps.jsonObject) issues.push("LOCAL_LLM_CAPABILITIES must include json_schema or json_object");

  const timeoutMs = number("LOCAL_LLM_TIMEOUT_MS", LOCAL_LLM_DEFAULTS.timeoutMs, 1_000, 120_000, true);
  const maxTokens = number("LOCAL_LLM_MAX_TOKENS", LOCAL_LLM_DEFAULTS.maxTokens, 100, 1_000, true);
  const temperature = number("LOCAL_LLM_TEMPERATURE", LOCAL_LLM_DEFAULTS.temperature, 0, 1, false);

  /* Node can send every fetch, loopback included, through a proxy. */
  if (read("NODE_USE_ENV_PROXY") === "1" || /--use-env-proxy\b/.test(source.NODE_OPTIONS ?? "")) {
    issues.push("NODE_USE_ENV_PROXY and --use-env-proxy must be off: a proxy could receive the text meant for the local model");
  }

  if (issues.length > 0) throw new EnvValidationError(issues);
  return Object.freeze({ baseUrl: baseUrl!, model: model!, caps, timeoutMs, maxTokens, temperature });
}
