/* Plan 79, Stage 6: a backend process that sends one transcription to whisper-server (ASR_URL) through
the real adapter, then waits to be killed. asr-persistent.test.ts kills it with SIGKILL while its
request waits on the model lock, which is how a leftover request is made. Test-only. */
import { wavFromPcm } from "../../src/modules/asr/audio-preprocess";
import { createWhisperServerProvider } from "../../src/services/asr/whisper-server.adapter";

const provider = createWhisperServerProvider({ baseUrl: process.env.ASR_URL ?? "" });
void provider.transcribe({ wav: wavFromPcm(Buffer.alloc(32_000)), language: "auto" }).then(
  () => console.log("fixture: replied"),
  () => console.log("fixture: failed"),
);
console.log("fixture: sent");
setInterval(() => {}, 60_000); // stay alive until killed
