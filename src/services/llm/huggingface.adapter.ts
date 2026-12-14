/* Plan 70b: Hugging Face (Inference Providers router or a dedicated Inference Endpoint) behind the
LlmProvider interface, using the OpenAI-compatible chat completions API. Server only.

- The router must be pinned to ONE provider (`org/model:provider`). :auto, :fastest, :cheapest or no
  suffix would let the router fail over between companies, so they are refused at construction
  (AGENTS.md "Never").
- Capabilities are passed in explicitly. They come from the hf:verify probe report for this exact
  model + provider, because tool calling, json_schema and thinking control depend on the serving
  provider, not on the model weights.
- Qwen3 may emit <think>…</think>; it is always stripped, and never returned or logged. */
import { failWith, parseArguments, parseJsonText, postJson, type FetchLike } from "./http";
import type { Capabilities, LlmMessage, LlmProvider, LlmRequest, LlmResult, LlmUsage, ToolCall } from "./provider";
import { LlmError } from "./provider";

export const HF_ROUTER_URL = "https://router.huggingface.co/v1";
const PROVIDER = "huggingface";
const ROUTER_HOST = "router.huggingface.co";
/* Router routing policies: each one may send a request to a different company. */
export const HF_ROUTING_POLICIES = ["auto", "fastest", "cheapest"] as const;

export const isRouterUrl = (baseUrl: string) => {
  try {
    return new URL(baseUrl).hostname === ROUTER_HOST;
  } catch {
    return false;
  }
};

/* The model ID without a `:provider` suffix. */
export const modelIdOf = (model: string) => model.split(":")[0] ?? model;

/* Why this model string can't be used with this base URL, or null when it can. */
export function pinningProblem(baseUrl: string, model: string): string | null {
  if (!isRouterUrl(baseUrl)) {
    return /^[A-Za-z0-9._/:-]{1,200}$/.test(model) ? null : "HF_MODEL must be a model name";
  }
  const match = /^([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+):([a-z0-9-]+)$/.exec(model);
  if (!match) return "HF_MODEL must be pinned to one provider, e.g. Qwen/Qwen3-32B:deepinfra";
  if ((HF_ROUTING_POLICIES as readonly string[]).includes(match[2]!)) {
    return `HF_MODEL must name a provider, not the :${match[2]} routing policy (it can fail over between providers)`;
  }
  return null;
}

export function stripThinking(text: string): string {
  // Closed blocks first, then an unclosed block that runs to the end of the reply.
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/<think>[\s\S]*$/i, "").trim();
}

function toOpenAiMessage(m: LlmMessage): Record<string, unknown> {
  if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
  if (m.role === "assistant" && "toolCalls" in m) {
    return {
      role: "assistant",
      content: null,
      tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })),
    };
  }
  return { role: m.role, content: m.content };
}

export function buildHfBody(model: string, caps: Capabilities, req: LlmRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    messages: [{ role: "system", content: req.system }, ...req.messages.map(toOpenAiMessage)],
    temperature: req.temperature,
    max_tokens: req.maxTokens,
    stream: false,
  };
  const mode = req.mode;
  if (mode.kind === "tools") {
    body.tools = mode.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
    body.tool_choice = mode.required ? "required" : "auto";
  } else if (mode.kind === "json_schema") {
    body.response_format = { type: "json_schema", json_schema: { name: mode.name, schema: mode.schema, strict: mode.strict ?? false } };
  } else {
    body.response_format = { type: "json_object" };
  }
  if (caps.thinkingControl) body.chat_template_kwargs = { enable_thinking: false };
  return body;
}

function supports(caps: Capabilities, req: LlmRequest): boolean {
  if (req.mode.kind === "tools") return caps.tools;
  if (req.mode.kind === "json_schema") return caps.jsonSchema;
  return caps.jsonObject;
}

type OpenAiReply = {
  choices?: Array<{
    finish_reason?: unknown;
    message?: {
      content?: unknown;
      tool_calls?: Array<{ id?: unknown; function?: { name?: unknown; arguments?: unknown } }>;
    };
  }>;
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
};

function usageOf(reply: OpenAiReply): LlmUsage | null {
  const u = reply.usage;
  return u && typeof u.prompt_tokens === "number" && typeof u.completion_tokens === "number"
    ? { inputTokens: u.prompt_tokens, outputTokens: u.completion_tokens }
    : null;
}

export function createHuggingFaceProvider(options: {
  token: string;
  model: string;
  caps: Capabilities;
  baseUrl?: string;
  fetchImpl?: FetchLike;
}): LlmProvider {
  const baseUrl = (options.baseUrl ?? HF_ROUTER_URL).replace(/\/+$/, "");
  const problem = pinningProblem(baseUrl, options.model);
  if (problem) throw new Error(problem);
  const url = `${baseUrl}/chat/completions`;

  return {
    id: "huggingface",
    model: options.model,
    caps: options.caps,
    async complete(req): Promise<LlmResult> {
      if (!supports(options.caps, req)) {
        console.error(`[llm] ${PROVIDER} failed: unsupported_mode`);
        throw new LlmError("unsupported_mode");
      }
      const started = Date.now();
      const raw = await postJson({
        provider: PROVIDER,
        url,
        token: options.token,
        body: buildHfBody(options.model, options.caps, req),
        signal: req.signal,
        fetchImpl: options.fetchImpl,
      });
      const reply = (raw ?? {}) as OpenAiReply;
      const choice = reply.choices?.[0];
      const base = {
        usage: usageOf(reply),
        provider: PROVIDER,
        model: options.model,
        finishReason: typeof choice?.finish_reason === "string" ? choice.finish_reason : "unknown",
        latencyMs: Date.now() - started,
      };

      const rawCalls = choice?.message?.tool_calls;
      if (req.mode.kind === "tools" && Array.isArray(rawCalls) && rawCalls.length > 0) {
        const calls: ToolCall[] = [];
        for (const [i, c] of rawCalls.entries()) {
          const name = c?.function?.name;
          const args = parseArguments(c?.function?.arguments);
          if (typeof name !== "string" || args === undefined) return failWith(PROVIDER, "bad_output");
          calls.push({ id: typeof c.id === "string" ? c.id : `call_${i}`, name, args });
        }
        return { ...base, turn: { kind: "tool_calls", calls } };
      }

      const content = choice?.message?.content;
      const text = typeof content === "string" ? stripThinking(content) : "";
      if (!text) return failWith(PROVIDER, "empty_reply");
      if (req.mode.kind === "tools") return { ...base, turn: { kind: "text", text } };
      const value = parseJsonText(text);
      if (value === undefined) return failWith(PROVIDER, "bad_json");
      return { ...base, turn: { kind: "json", value } };
    },
  };
}
