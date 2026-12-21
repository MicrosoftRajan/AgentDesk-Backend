/* Plan 79, Stage 5: a child process for asr-shutdown.test.ts. It runs the real startServer with the
real shutdown path, the ASR routes, and a fake provider that never answers (a whisper-server stuck on
a request). The test sends a transcription, then SIGTERM. Test-only; no secrets. */
import type { Env } from "../../src/config/env";
import { createAsrService } from "../../src/modules/asr/asr.service";
import { startServer } from "../../src/server";
import type { AsrProvider } from "../../src/services/asr/provider";
import { FakeAuthRepository } from "../helpers/fake-auth-repository";

const SECRET = new TextEncoder().encode(process.env.FIXTURE_JWT_SECRET ?? "");
const NOW = new Date(process.env.FIXTURE_NOW ?? "");

let upstreamCalls = 0;
const stuck: AsrProvider = {
  id: "fake",
  transcribe: () => {
    upstreamCalls++;
    console.log(`fixture: upstream call ${upstreamCalls}`);
    return new Promise(() => {}); // never answers
  },
  health: async () => true,
};

const asr = createAsrService({
  provider: stuck,
  ffmpegPath: "ffmpeg",
  maxSeconds: 5,
  timeoutMs: 60_000,
  patientSurface: () => false,
  // Unset → the production grace (ASR_SHUTDOWN_GRACE_MS, 6 s).
  shutdownGraceMs: process.env.FIXTURE_GRACE_MS ? Number(process.env.FIXTURE_GRACE_MS) : undefined,
});
asr.start();

const server = startServer(
  { PORT: 0 } as Env,
  [],
  {
    auth: {
      repo: new FakeAuthRepository(),
      email: { send: async () => {} },
      settings: { jwtSecret: SECRET, accessTokenTtlSeconds: 900, refreshTokenTtlDays: 30, frontendUrl: undefined, appScheme: "agentdesk" },
      clock: () => NOW,
      defer: () => {},
    },
    asr: { service: asr },
  },
  [{ name: "speech-to-text queue", run: asr.drain }],
);
server.on("listening", () => {
  const address = server.address();
  if (address && typeof address === "object") console.log(`fixture: port ${address.port}`);
});
