/* Plan 70b — verify a Hugging Face model + provider BEFORE configuring it (docs/09 §4.2).

Step 1, availability (public, no token): reads the model's inferenceProviderMapping on the Hub and the
router's /v1/models list. A pinned `org/model:provider` must be listed there and live. Without a
:provider suffix it lists the providers that serve the model. Exits 3 when the model isn't served.

Step 2, capability probe (--probe, needs HF_TOKEN in the environment and a pinned model): a few short
calls with fixed synthetic text only (no patient data): tools (auto and required), json_schema
(strict), json_object, thinking control (enable_thinking=false) and a streaming handshake. Each is
pass/fail with latency. Raw replies are never printed or saved.

Writes eval/reports/verify-<model>-<date>.json (git-ignored) and prints the suggested HF_CAPABILITIES.
The token is never printed.

Usage:
  npm run hf:verify -- --model=Qwen/Qwen3-32B:deepinfra            (availability only)
  HF_TOKEN=hf_… npm run hf:verify -- --model=Qwen/Qwen3-32B:deepinfra --probe
  npm run hf:verify -- --model=<served id> --base-url=https://<endpoint>/v1 \
    --expect-repo=Qwen/Qwen3-8B --expect-revision=<40-char sha> --probe            (dedicated endpoint)

Dedicated endpoints (plan 70b-2): before probing, GET <base-url>/models (with the token) must list
exactly one served model whose id equals --model; if it names a repo, that repo must be --expect-repo.
The repo + revision you confirmed on the endpoint's page are written into the report. */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { HF_ROUTER_URL, buildHfBody, createHuggingFaceProvider, isRouterUrl, modelIdOf, pinningProblem, stripThinking } from "../src/services/llm/huggingface.adapter";
import { LlmError, type Capabilities, type LlmRequest } from "../src/services/llm/provider";
import { REVISION_SHA, endpointIdentity, parseServedModels, type Identity } from "../eval/endpoint-identity";

const TIMEOUT_MS = 30_000;
const REPORTS = path.resolve(__dirname, "..", "eval", "reports");

type Availability = {
  modelId: string;
  hubMapping: Array<{ provider: string; status: string; task?: string }>;
  router: Array<{ provider: string; status: string; contextLength?: number; priceIn?: number; priceOut?: number; tools?: boolean; structured?: boolean }>;
  pinned: string | null;
  servedLive: boolean;
};

type Probe = { name: string; pass: boolean; detail: string; latencyMs: number };

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}
const flag = (name: string) => process.argv.includes(`--${name}`);

function refuse(reason: string, code = 2): never {
  console.error(`hf-verify: ${reason}`);
  process.exit(code);
}

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`GET ${new URL(url).host}${new URL(url).pathname} answered ${res.status}`);
  return res.json();
}

const num = (v: unknown) => (typeof v === "number" ? v : undefined);
const bool = (v: unknown) => (typeof v === "boolean" ? v : undefined);

async function availability(model: string, baseUrl: string): Promise<Availability> {
  const modelId = modelIdOf(model);
  const pinned = model.includes(":") ? model.split(":")[1]! : null;

  const hub = (await getJson(`https://huggingface.co/api/models/${modelId}?expand[]=inferenceProviderMapping`)) as { inferenceProviderMapping?: unknown };
  const mappingRaw = hub.inferenceProviderMapping;
  const hubMapping: Availability["hubMapping"] = Array.isArray(mappingRaw)
    ? mappingRaw.map((m: Record<string, unknown>) => ({ provider: String(m.provider), status: String(m.status), task: m.task ? String(m.task) : undefined }))
    : Object.entries((mappingRaw ?? {}) as Record<string, Record<string, unknown>>).map(([provider, m]) => ({ provider, status: String(m.status), task: m.task ? String(m.task) : undefined }));

  const list = (await getJson(`${HF_ROUTER_URL}/models`)) as { data?: Array<{ id?: string; providers?: Array<Record<string, unknown>> }> };
  const entry = list.data?.find((d) => d.id === modelId);
  const router: Availability["router"] = (entry?.providers ?? []).map((p) => {
    const pricing = (p.pricing ?? {}) as Record<string, unknown>;
    return {
      provider: String(p.provider),
      status: String(p.status),
      contextLength: num(p.context_length),
      priceIn: num(pricing.input),
      priceOut: num(pricing.output),
      tools: bool(p.supports_tools),
      structured: bool(p.supports_structured_output),
    };
  });

  const live = router.filter((p) => p.status === "live");
  const servedLive = isRouterUrl(baseUrl) ? (pinned ? live.some((p) => p.provider === pinned) : live.length > 0) : true;
  return { modelId, hubMapping, router, pinned, servedLive };
}

/* ---- Step 2: capability probe (synthetic text only) ---------------------------------------------- */

const SYNTHETIC_TOOL = {
  name: "find_patient",
  description: "Find a registered patient by name.",
  parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
};
const SYNTHETIC_SCHEMA = {
  type: "object",
  properties: { answer: { type: "string", enum: ["yes", "no"] } },
  required: ["answer"],
  additionalProperties: false,
};
const ALL: Capabilities = { tools: true, jsonSchema: true, jsonObject: true, thinkingControl: false };

const baseReq = (mode: LlmRequest["mode"], user: string): LlmRequest => ({
  system: "You are a test harness. Follow the output format exactly.",
  messages: [{ role: "user", content: user }],
  mode,
  maxTokens: 200,
  temperature: 0.2,
  signal: AbortSignal.timeout(TIMEOUT_MS),
});

async function timed(name: string, run: () => Promise<{ pass: boolean; detail: string }>): Promise<Probe> {
  const started = Date.now();
  try {
    const { pass, detail } = await run();
    return { name, pass, detail, latencyMs: Date.now() - started };
  } catch (error) {
    const code = error instanceof LlmError ? error.code : (error as Error).name;
    return { name, pass: false, detail: `error ${code}`, latencyMs: Date.now() - started };
  }
}

async function rawPost(url: string, token: string, body: Record<string, unknown>) {
  return fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

async function probe(model: string, baseUrl: string, token: string): Promise<Probe[]> {
  const provider = createHuggingFaceProvider({ token, model, baseUrl, caps: ALL });
  const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const probes: Probe[] = [];

  for (const required of [false, true]) {
    probes.push(
      await timed(`tools_${required ? "required" : "auto"}`, async () => {
        const r = await provider.complete(baseReq({ kind: "tools", tools: [SYNTHETIC_TOOL], required }, "Find the patient named Test Person."));
        const ok = r.turn.kind === "tool_calls" && r.turn.calls[0]?.name === "find_patient";
        return { pass: ok, detail: ok ? "tool call returned" : `got ${r.turn.kind}` };
      }),
    );
  }
  probes.push(
    await timed("json_schema_strict", async () => {
      const r = await provider.complete(baseReq({ kind: "json_schema", name: "probe", schema: SYNTHETIC_SCHEMA, strict: true }, "Is 2 greater than 1? Answer yes or no."));
      const ok = r.turn.kind === "json" && ["yes", "no"].includes((r.turn.value as { answer?: string })?.answer ?? "");
      return { pass: ok, detail: ok ? "schema-shaped JSON" : "reply did not match the schema" };
    }),
  );
  probes.push(
    await timed("json_object", async () => {
      const r = await provider.complete(baseReq({ kind: "json_object" }, "Reply with a JSON object with one key \"ok\" set to true."));
      const ok = r.turn.kind === "json" && typeof r.turn.value === "object" && r.turn.value !== null;
      return { pass: ok, detail: ok ? "JSON object" : "not a JSON object" };
    }),
  );
  probes.push(
    await timed("thinking_control", async () => {
      const body = buildHfBody(model, { ...ALL, thinkingControl: true }, baseReq({ kind: "json_object" }, "Reply with a JSON object {\"ok\": true}."));
      const res = await rawPost(url, token, body);
      if (!res.ok) return { pass: false, detail: `chat_template_kwargs refused (${res.status})` };
      const json = (await res.json()) as { choices?: Array<{ message?: { content?: unknown; reasoning_content?: unknown } }> };
      const msg = json.choices?.[0]?.message;
      const content = typeof msg?.content === "string" ? msg.content : "";
      const thought = /<think>\s*\S/i.test(content) || (typeof msg?.reasoning_content === "string" && msg.reasoning_content.trim() !== "");
      return { pass: !thought && stripThinking(content).length > 0, detail: thought ? "model still produced thinking" : "no thinking in reply" };
    }),
  );
  probes.push(
    await timed("streaming", async () => {
      const body = { ...buildHfBody(model, ALL, baseReq({ kind: "json_object" }, "Reply with {\"ok\": true}.")), stream: true };
      const res = await rawPost(url, token, body);
      const sse = res.ok && (res.headers.get("content-type") ?? "").includes("text/event-stream");
      await res.body?.cancel();
      return { pass: sse, detail: sse ? "event stream" : `no event stream (${res.status})` };
    }),
  );
  return probes;
}

function suggestedCaps(probes: Probe[]): string {
  const pass = (n: string) => probes.find((p) => p.name === n)?.pass === true;
  const caps: string[] = [];
  if (pass("tools_auto") && pass("tools_required")) caps.push("tools");
  if (pass("json_schema_strict")) caps.push("json_schema");
  if (pass("json_object")) caps.push("json_object");
  if (pass("thinking_control")) caps.push("thinking_control");
  return caps.join(",");
}

async function main() {
  const model = arg("model") ?? refuse("give --model=org/name[:provider]");
  const baseUrl = (arg("base-url") ?? HF_ROUTER_URL).replace(/\/+$/, "");
  if (!/^https:\/\//.test(baseUrl)) refuse("--base-url must be https://");
  const wantProbe = flag("probe");

  console.log(`hf-verify: ${model} via ${isRouterUrl(baseUrl) ? "the HF router" : "a dedicated endpoint"}`);
  const avail = isRouterUrl(baseUrl) ? await availability(model, baseUrl) : null;
  if (avail) {
    console.log(`  Hub provider mapping: ${avail.hubMapping.length ? avail.hubMapping.map((m) => `${m.provider} (${m.status})`).join(", ") : "none"}`);
    if (avail.router.length === 0) console.log("  Router /v1/models: not listed");
    for (const p of avail.router) {
      console.log(
        `  Router: ${p.provider} — ${p.status}, context ${p.contextLength ?? "?"}, price in/out ${p.priceIn ?? "?"}/${p.priceOut ?? "?"} (as listed; assumed USD per 1M tokens), tools ${p.tools ?? "?"}, structured ${p.structured ?? "?"}`,
      );
    }
  }

  let probes: Probe[] = [];
  let endpoint: (Identity & { expectRepo: string; expectRevision: string }) | null = null;
  if (avail && !avail.servedLive) {
    console.log(`  RESULT: not served${avail.pinned ? ` by ${avail.pinned}` : ""}. Do not configure this model on the router.`);
  } else if (wantProbe) {
    const problem = pinningProblem(baseUrl, model);
    if (problem) refuse(problem);
    const token = process.env.HF_TOKEN?.trim();
    if (!token || /\s/.test(token)) refuse("set HF_TOKEN in the environment for --probe (it is never printed)");
    if (!avail) {
      const expectRepo = arg("expect-repo") ?? refuse("a dedicated endpoint needs --expect-repo=<org/model> (as shown on the endpoint's page)");
      const expectRevision = arg("expect-revision") ?? refuse("a dedicated endpoint needs --expect-revision=<40-char commit sha> (as shown on the endpoint's page)");
      if (!REVISION_SHA.test(expectRevision)) refuse("--expect-revision must be a full 40-character commit sha");
      const res = await fetch(`${baseUrl}/models`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) refuse(`GET /models on the endpoint answered ${res.status}`);
      const identity = endpointIdentity(parseServedModels(await res.json()), model, expectRepo);
      if ("problem" in identity) refuse(identity.problem);
      endpoint = { ...identity, expectRepo, expectRevision };
      console.log(`  Served model: id ${identity.served.id}, root ${identity.served.root ?? "?"}, max_model_len ${identity.served.maxModelLen ?? "?"}`);
      console.log(
        identity.check === "verified"
          ? `  Identity: the endpoint names ${identity.repoSeen}; revision ${expectRevision} as confirmed on its page`
          : `  Identity: the endpoint shows only a local path; recording ${expectRepo}@${expectRevision} as confirmed on its page`,
      );
      console.log(`  Use HF_MODEL=${identity.served.id}`);
    }
    probes = await probe(model, baseUrl, token);
    for (const p of probes) console.log(`  probe ${p.name}: ${p.pass ? "pass" : "FAIL"} (${p.detail}, ${p.latencyMs} ms)`);
    console.log(`  Suggested HF_CAPABILITIES=${suggestedCaps(probes) || "(none: do not use this model)"}`);
  }

  mkdirSync(REPORTS, { recursive: true });
  const date = new Date().toISOString().slice(0, 10);
  const file = path.join(REPORTS, `verify-${model.replace(/[^A-Za-z0-9.-]+/g, "_")}-${date}.json`);
  writeFileSync(
    file,
    `${JSON.stringify({ checkedAt: new Date().toISOString(), model, baseUrl, availability: avail, endpoint, probes, suggestedCapabilities: probes.length ? suggestedCaps(probes) : null }, null, 2)}\n`,
  );
  console.log(`  Report: ${path.relative(process.cwd(), file)}`);
  if (avail && !avail.servedLive) process.exit(3);
}

main().catch((error: unknown) => {
  console.error(`hf-verify: failed: ${(error as Error).message}`);
  process.exit(1);
});
