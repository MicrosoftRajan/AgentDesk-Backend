/* Plan 70b: a scripted LlmProvider for tests. Each call takes the next scripted step: a ModelTurn to
return, an LlmError to throw, or a function of the request. Every request is recorded. */
import { LlmError, type Capabilities, type LlmErrorCode, type LlmProvider, type LlmRequest, type LlmResult, type ModelTurn } from "../../src/services/llm/provider";

export type Step = ModelTurn | { error: LlmErrorCode } | ((req: LlmRequest) => ModelTurn | Promise<ModelTurn>);

export const JSON_ONLY: Capabilities = { tools: false, jsonSchema: false, jsonObject: true, thinkingControl: false };
export const ALL_CAPS: Capabilities = { tools: true, jsonSchema: true, jsonObject: true, thinkingControl: true };

export class FakeLlmProvider implements LlmProvider {
  readonly id = "fake" as const;
  readonly requests: LlmRequest[] = [];
  private readonly steps: Step[];

  constructor(
    steps: Step[] = [],
    readonly caps: Capabilities = ALL_CAPS,
    readonly model = "fake-model",
    private readonly usage = { inputTokens: 100, outputTokens: 10 },
  ) {
    this.steps = [...steps];
  }

  get calls() {
    return this.requests.length;
  }

  push(...steps: Step[]) {
    this.steps.push(...steps);
  }

  async complete(req: LlmRequest): Promise<LlmResult> {
    this.requests.push(req);
    const step = this.steps.shift();
    if (step === undefined) throw new Error("FakeLlmProvider: no scripted step left");
    if (typeof step === "function") return this.result(await step(req));
    if ("error" in step) throw new LlmError(step.error);
    return this.result(step);
  }

  private result(turn: ModelTurn): LlmResult {
    return { turn, usage: this.usage, provider: "fake", model: this.model, finishReason: "stop", latencyMs: 1 };
  }
}
