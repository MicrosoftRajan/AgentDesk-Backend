/* Plan 88: a llama-server (llama.cpp) on this computer, behind the LlmProvider interface. Server only.
Since plan 100 it is the only language model.

It carries one request and reads one reply. What the reply means is not its business.
- One call per request: no retry, no repair, no other provider.
- Only this computer, checked here as well as in the settings. A redirect is never followed.
- The body is read up to a fixed size. An error body isn't read at all.
- The reply has to be exactly one JSON value. Text around it, a code fence or <think> is refused, not
  cleaned up. Reasoning and the server's own model name (it can be a file path) are dropped.
- Logs carry `[llm] local failed: <code>` and nothing else.

No key is needed or sent. */
import { abortCode, failWith, type FetchLike } from "./http";
import type { Capabilities, LlmMessage, LlmProvider, LlmRequest, LlmResult, LlmUsage } from "./provider";

const PROVIDER = "local";
/* An extraction is under 2 KB; the rest is room for llama-server's own fields. */
export const LOCAL_REPLY_MAX_BYTES = 65_536;

export const LOCAL_HEALTH_TIMEOUT_MS = 2_500;

/* Plan 101: how the backend's container reaches this same computer. The only other address there is, and only
accepted when the settings ask for it (LOCAL_LLM_REAL_DATA=1). */
export const DOCKER_HOST_URL = "http://host.docker.internal:8080";

export type LocalLlmSettings = { baseUrl: string; model: string; caps: Capabilities; timeoutMs: number; fromDocker?: boolean };

/* Why this address can't be used, or null when it can. Never repeats the address. */
export function localUrlProblem(baseUrl: string, fromDocker = false): string | null {
  if (fromDocker && baseUrl === DOCKER_HOST_URL) return null;
  const problem = "LOCAL_LLM_URL must be http://127.0.0.1:<port> or http://[::1]:<port>, with nothing after the port";
  /* Checked as written, so no second spelling of an address has to be understood. */
  const port = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):(\d{1,5})\/?$/.exec(baseUrl)?.[1];
  return port !== undefined && Number(port) >= 1 && Number(port) <= 65_535 ? null : problem;
}

/* Plan 100: is the model loaded? llama-server answers 200 only then (503 while loading), also while it works on a
request. Never throws, follows no redirect and reads no body. */
export async function localHealth(baseUrl: string, fetchImpl: FetchLike = fetch, fromDocker = false): Promise<boolean> {
  if (localUrlProblem(baseUrl, fromDocker)) return false;
  try {
    const res = await fetchImpl(`${baseUrl.replace(/\/$/, "")}/health`, { redirect: "manual", signal: AbortSignal.timeout(LOCAL_HEALTH_TIMEOUT_MS) });
    await res.body?.cancel().catch(() => undefined);
    return res.status === 200;
  } catch {
    return false;
  }
}

async function readCapped(res: Response, signal: AbortSignal): Promise<string> {
  if (!res.body) return failWith(PROVIDER, "empty_reply");
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let step: Awaited<ReturnType<typeof reader.read>>;
    try {
      step = await reader.read();
    } catch (error) {
      return failWith(PROVIDER, abortCode(error, signal) ?? "network");
    }
    if (step.done) break;
    total += step.value.byteLength;
    if (total > LOCAL_REPLY_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return failWith(PROVIDER, "reply_too_large");
    }
    chunks.push(step.value);
  }
  if (total === 0) return failWith(PROVIDER, "empty_reply");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return failWith(PROVIDER, "bad_json");
  }
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return failWith(PROVIDER, "bad_json");
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function usageOf(usage: unknown): LlmUsage | null {
  if (!isObject(usage)) return null;
  const { prompt_tokens: input, completion_tokens: output } = usage;
  const count = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0;
  return count(input) && count(output) ? { inputTokens: input, outputTokens: output } : null;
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

/* The OpenAI-style body, which llama-server accepts. */
export function buildChatBody(model: string, caps: Capabilities, req: LlmRequest): Record<string, unknown> {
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

export function createLocalProvider(settings: LocalLlmSettings, fetchImpl: FetchLike = fetch): LlmProvider {
  const problem = localUrlProblem(settings.baseUrl, settings.fromDocker);
  if (problem) throw new Error(problem);
  const url = `${settings.baseUrl.replace(/\/$/, "")}/v1/chat/completions`;
  const caps: Capabilities = { ...settings.caps, tools: false };

  return {
    id: "local",
    model: settings.model,
    caps,
    async complete(req: LlmRequest): Promise<LlmResult> {
      const mode = req.mode.kind;
      if (mode === "tools" || (mode === "json_schema" ? !caps.jsonSchema : !caps.jsonObject)) return failWith(PROVIDER, "unsupported_mode");
      if (req.signal.aborted) return failWith(PROVIDER, abortCode(req.signal.reason, req.signal) ?? "aborted");

      const started = Date.now();
      const signal = AbortSignal.any([req.signal, AbortSignal.timeout(settings.timeoutMs)]);
      let res: Response;
      try {
        res = await fetchImpl(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(buildChatBody(settings.model, caps, req)),
          redirect: "manual",
          signal,
        });
      } catch (error) {
        return failWith(PROVIDER, abortCode(error, signal) ?? "network");
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) return failWith(PROVIDER, "redirected");
        return failWith(PROVIDER, res.status === 429 ? "rate_limited" : `http_${res.status}`);
      }
      if (!/^application\/json\b/i.test(res.headers.get("content-type") ?? "")) {
        await res.body?.cancel().catch(() => undefined);
        return failWith(PROVIDER, "bad_json");
      }

      const reply = parse(await readCapped(res, signal));
      const choice: unknown = isObject(reply) && Array.isArray(reply.choices) ? reply.choices[0] : undefined;
      if (!isObject(reply) || !isObject(choice)) return failWith(PROVIDER, "empty_reply");
      /* Cut off by the token limit: never used, even if what arrived can be read. */
      if (choice.finish_reason === "length") return failWith(PROVIDER, "truncated");
      if (choice.finish_reason !== "stop") return failWith(PROVIDER, "bad_output");
      const content = isObject(choice.message) ? choice.message.content : undefined;
      if (typeof content !== "string" || content.trim() === "") return failWith(PROVIDER, "empty_reply");

      return {
        turn: { kind: "json", value: parse(content) },
        usage: usageOf(reply.usage),
        provider: PROVIDER,
        model: settings.model,
        finishReason: "stop",
        latencyMs: Date.now() - started,
      };
    },
  };
}
