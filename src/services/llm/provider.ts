/* Plan 70b: the provider-neutral LLM interface. Server only.

Every adapter (Cohere, Hugging Face, the test fake) implements LlmProvider. The orchestrator (plan 70d)
and the eval harness (backend/eval) only ever see these types, so a provider can be swapped without
touching them. Switching the configured provider is a separate, explicitly approved step: see
config/llm-env.ts (Cohere stays the default).

Rules every adapter follows:
- plain fetch with an injectable fetchImpl (no SDK, no new library);
- the key goes only in the Authorization header;
- logs carry `[llm] <provider> failed: <code>` and nothing else: never the prompt, the reply, a tool
  argument, the key or a provider response body;
- a mode the provider's caps don't support throws LlmError("unsupported_mode"); nothing degrades silently. */

export type JsonSchema = Record<string, unknown>;

/* A tool call as the model asked for it. args is already JSON-parsed, but NOT validated: the caller
validates it against the tool's zod schema. */
export type ToolCall = { id: string; name: string; args: unknown };

export type LlmMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string }
  | { role: "assistant"; toolCalls: ToolCall[] }
  /* A tool result. Content is handle-labelled JSON (P1, D1, A1, S1), never database IDs. */
  | { role: "tool"; toolCallId: string; content: string };

export type ToolSpec = { name: string; description: string; parameters: JsonSchema };

/* What a provider + model is known to support. For Hugging Face these come from the hf:verify probe
report, never from documentation. */
export type Capabilities = { tools: boolean; jsonSchema: boolean; jsonObject: boolean; thinkingControl: boolean };

export type LlmMode =
  | { kind: "tools"; tools: ToolSpec[]; required: boolean }
  | { kind: "json_schema"; name: string; schema: JsonSchema; strict?: boolean }
  | { kind: "json_object" };

export type LlmRequest = {
  system: string;
  messages: LlmMessage[];
  mode: LlmMode;
  maxTokens: number;
  temperature: number;
  signal: AbortSignal;
};

export type ModelTurn =
  | { kind: "tool_calls"; calls: ToolCall[] }
  | { kind: "json"; value: unknown }
  /* Free text. Never shown to a user for anything about records (docs/09 §3). */
  | { kind: "text"; text: string };

export type LlmUsage = { inputTokens: number; outputTokens: number };

export type LlmResult = {
  turn: ModelTurn;
  usage: LlmUsage | null;
  provider: string;
  model: string;
  finishReason: string;
  latencyMs: number;
  /* Set by withResilience: how many retries this result needed (0 or 1). */
  retries?: number;
};

/* local: plan 88. The staff assistant uses it only with AI_STAFF_PROVIDER=local (plan 91). */
export type ProviderId = "cohere" | "huggingface" | "local" | "fake";

export interface LlmProvider {
  readonly id: ProviderId;
  readonly model: string;
  readonly caps: Capabilities;
  /* Throws LlmError on any failure. */
  complete(req: LlmRequest): Promise<LlmResult>;
}

export type LlmErrorCode =
  | "timeout"
  | "aborted"
  | "network"
  | "rate_limited"
  | `http_${number}`
  | "bad_json"
  | "bad_output"
  | "empty_reply"
  /* Plan 88 (local adapter and extraction request) */
  | "truncated"
  | "reply_too_large"
  | "redirected"
  | "input_too_long"
  | "unsupported_mode"
  /* Plan 91 (one-at-a-time.ts): too many requests are waiting, or this one waited too long */
  | "busy"
  | "circuit_open";

export class LlmError extends Error {
  constructor(readonly code: LlmErrorCode) {
    super(`LLM request failed: ${code}`);
    this.name = "LlmError";
  }
}

export const isLlmError = (error: unknown): error is LlmError => error instanceof LlmError;
