/* Plan 79, Stage 5: request shapes for /api/v1/asr. The body is raw audio, checked by the service. */
import { z } from "zod";
import { ASR_LANGUAGES } from "../../services/asr/provider";

export const transcribeQuery = z.strictObject({
  language: z.enum(ASR_LANGUAGES as readonly ["auto", "en", "hi"]).optional(),
});

export type TranscribeQuery = z.infer<typeof transcribeQuery>;

export const statusQuery = z.strictObject({});
