/* Plan 70b: Cohere v2 chat behind the LlmProvider interface. Server only.

Reuses the endpoint from services/cohere.ts (the doctor summary client, plan 39e), which is unchanged.

Cohere specifics (docs.cohere.com/reference/chat, checked 2026-12-13):
- tools are OpenAI-shaped; tool_calls[].function.arguments is a JSON string;
- tool_choice is "REQUIRED" or "NONE" (omitted = the model decides); strict_tools makes calls follow
  the schema;
- response_format (json_object, optionally with json_schema) cannot be sent together with tools;
- message.tool_plan (the model's own plan text) is dropped here: never returned, stored or logged;
- usage.billed_units carries input/output tokens, usage.tokens as a fallback. */
import { COHERE_CHAT_URL } from "../cohere";
import { failWith, parseArguments, parseJsonText, postJson, type FetchLike } from "./http";
import type { Capabilities, LlmMessage, LlmProvider, LlmRequest, LlmResult, LlmUsage, ToolCall } from "./provider";

/* jsonSchema is false (fixed 2026-12-13 after the first live eval: every call was HTTP 400). Cohere's
JSON Schema mode rejects keywords the decision envelope needs: oneOf (the `next` union), minLength /
maxLength, minItems / maxItems, and objects with no required field (the free-form tool `args`); see
docs.cohere.com/docs/structured-outputs. So the envelope goes as json_object with the schema written
into the system prompt, the same JSON mode the doctor summary (plan 39e) already uses with Cohere.
zod still validates every reply, with one repair call (services/llm/turn.ts). The adapter can still
encode json_schema if a caller asks for it explicitly. */
export const COHERE_CAPS: Capabilities = { tools: true, jsonSchema: false, jsonObject: true, thinkingControl: false };

const PROVIDER = "cohere";

function toCohereMessage(m: LlmMessage): Record<string, unknown> {
  if (m.role === "tool") {
    return { role: "tool", tool_call_id: m.toolCallId, content: [{ type: "document", document: { data: m.content } }] };
  }
  if (m.role === "assistant" && "toolCalls" in m) {
    return {
      role: "assistant",
      tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })),
    };
  }
  return { role: m.role, content: m.content };
}

export function buildCohereBody(model: string, req: LlmRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    messages: [{ role: "system", content: req.system }, ...req.messages.map(toCohereMessage)],
    temperature: req.temperature,
    max_tokens: req.maxTokens,
  };
  const mode = req.mode;
  if (mode.kind === "tools") {
    body.tools = mode.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
    body.strict_tools = true;
    if (mode.required) body.tool_choice = "REQUIRED";
  } else if (mode.kind === "json_schema") {
    body.response_format = { type: "json_object", json_schema: mode.schema };
  } else {
    body.response_format = { type: "json_object" };
  }
  return body;
}

type CohereReply = {
  finish_reason?: string;
  message?: {
    content?: Array<{ type?: string; text?: unknown }>;
    tool_calls?: Array<{ id?: unknown; function?: { name?: unknown; arguments?: unknown } }>;
  };
  usage?: {
    billed_units?: { input_tokens?: unknown; output_tokens?: unknown };
    tokens?: { input_tokens?: unknown; output_tokens?: unknown };
  };
};

function usageOf(reply: CohereReply): LlmUsage | null {
  for (const u of [reply.usage?.billed_units, reply.usage?.tokens]) {
    if (u && typeof u.input_tokens === "number" && typeof u.output_tokens === "number") {
      return { inputTokens: u.input_tokens, outputTokens: u.output_tokens };
    }
  }
  return null;
}

export function createCohereProvider(options: { apiKey: string; model: string; fetchImpl?: FetchLike }): LlmProvider {
  return {
    id: "cohere",
    model: options.model,
    caps: COHERE_CAPS,
    async complete(req): Promise<LlmResult> {
      const started = Date.now();
      const raw = await postJson({
        provider: PROVIDER,
        url: COHERE_CHAT_URL,
        token: options.apiKey,
        body: buildCohereBody(options.model, req),
        signal: req.signal,
        fetchImpl: options.fetchImpl,
      });
      const reply = (raw ?? {}) as CohereReply;
      const base = {
        usage: usageOf(reply),
        provider: PROVIDER,
        model: options.model,
        finishReason: typeof reply.finish_reason === "string" ? reply.finish_reason : "unknown",
        latencyMs: Date.now() - started,
      };

      const rawCalls = reply.message?.tool_calls;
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

      const content = reply.message?.content;
      const text = Array.isArray(content)
        ? content
            .filter((c) => c?.type === "text" && typeof c.text === "string")
            .map((c) => c.text as string)
            .join("")
        : "";
      if (!text.trim()) return failWith(PROVIDER, "empty_reply");
      if (req.mode.kind === "tools") return { ...base, turn: { kind: "text", text } };
      const value = parseJsonText(text);
      if (value === undefined) return failWith(PROVIDER, "bad_json");
      return { ...base, turn: { kind: "json", value } };
    },
  };
}
