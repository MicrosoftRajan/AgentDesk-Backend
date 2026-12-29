/* Asks for one JSON reply of a given shape: json_schema when the provider supports it, otherwise json_object with
the schema written into the system prompt. A provider with neither is refused (unsupported_mode). */
import type { ZodType } from "zod";
import { LlmError, type JsonSchema, type LlmMode, type LlmProvider } from "./provider";

export type EnvelopeSchema<T> = { name: string; zod: ZodType<T>; json: JsonSchema; strict?: boolean };

export function chooseMode(provider: LlmProvider, schema: EnvelopeSchema<unknown>, system: string): { mode: LlmMode; system: string } {
  if (provider.caps.jsonSchema) {
    return { mode: { kind: "json_schema", name: schema.name, schema: schema.json, strict: schema.strict }, system };
  }
  if (provider.caps.jsonObject) {
    return {
      mode: { kind: "json_object" },
      system: `${system}\n\nReply with exactly one JSON object that matches this JSON Schema, and nothing else:\n${JSON.stringify(schema.json)}`,
    };
  }
  throw new LlmError("unsupported_mode");
}
