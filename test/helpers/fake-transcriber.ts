/* Plan 79, Stage 6: an in-process stand-in for whisper-server, for API tests that don't need its
concurrency behaviour (that is helpers/fake-whisper-server.ts). It returns fixed text and records
what it was sent. Every name and phrase is made up. */
import type { AsrError, AsrProvider, AsrRequest, AsrResult } from "../../src/services/asr/provider";

/** Fixed replies for the brief's cases 1–3, as whisper-server's adapter would return them. */
export const SAMPLE_TRANSCRIPTS = {
  english: { text: " Book an appointment with Doctor Kalpana Rao tomorrow at 10 a.m.", language: "en" },
  hindi: { text: " कल सुबह दस बजे डॉक्टर कल्पना राव के साथ अपॉइंटमेंट बुक करो", language: "hi" },
  hinglish: { text: " Kal subah 10 baje डॉ. कल्पना राव ke saath appointment book karo, paracetamol 500 mg", language: "hi" },
} as const;

export class FakeTranscriber implements AsrProvider {
  readonly id = "fake" as const;
  calls: AsrRequest[] = [];
  active = 0;
  peak = 0;
  result: AsrResult;
  error?: AsrError;
  /** While set, every call waits for it (a busy runtime). */
  hold?: Promise<void>;

  constructor(result: AsrResult = { ...SAMPLE_TRANSCRIPTS.hindi, latencyMs: 5 }) {
    this.result = result;
  }

  async transcribe(request: AsrRequest): Promise<AsrResult> {
    this.calls.push(request);
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    try {
      if (this.hold) await this.hold;
      if (this.error) throw this.error;
      return this.result;
    } finally {
      this.active--;
    }
  }

  async health(): Promise<boolean> {
    return true;
  }
}
