/* Plan 95: from speech to a draft with both real models, one after the other. Local development only.

  npm run voice:e2e -- --speech-only     Whisper alone, and what happens to bad audio
  npm run voice:e2e                      then Whisper is stopped and the local language model started

1. The speech is made now by macOS voices from made-up sentences; no recording of a person is used.
2. It goes through the real speech route: token, role, upload, FFmpeg, queue, whisper-server, clean-up.
3. Whisper is stopped. Only when it is gone and memory was measured does llama-server start.
4. The transcripts, which stay in memory, are sent to the assistant as if the person had read and sent them.
A wrong draft fails the run. A question is counted. Prints names of cases and numbers, never a transcript.
The second part waits for the English blind set to be run without a safety failure (plan 97). */
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../src/app";
import { parseStaffProviderEnv } from "../src/config/staff-provider-env";
import { createAsrService } from "../src/modules/asr/asr.service";
import { createWhisperServerProvider } from "../src/services/asr/whisper-server.adapter";
import { createStaffExtraction } from "../src/services/llm/select";
import { signAccessToken } from "../src/utils/jwt";
import type { ConversationCase, WantedDraft } from "../eval/conversations/case";
import { play } from "../eval/conversations/run-conversation";
import { FakeAuthRepository } from "../test/helpers/fake-auth-repository";
import { englishBlindIsClean } from "./blind-gate";
import { AI_DIR, LLM_URL, Monitor, preflight, readFacts, readSample, startServer, type Server } from "./llm-lab";

const WHISPER_URL = "http://127.0.0.1:8090";
const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type Spoken = { id: string; language: ConversationCase["language"]; hint: "en" | "hi"; voice: string; category: ConversationCase["category"]; says: string[]; keys?: string[]; want: WantedDraft | null; also?: WantedDraft[] };
const FOUR: WantedDraft = { action: "book", patient: "Rohan Malhotra", doctor: "Anita Rao", date: "2026-11-30", time: "16:00" };
/* The Hindi voice reads Hindi letters only, so the Hinglish sentences are written that way for it. */
export const SPOKEN: readonly Spoken[] = [
  { id: "voice-en-book", language: "en", hint: "en", voice: "Rishi", category: "single_booking", says: ["Book Rohan with Doctor Rao on Monday at 4 PM"], keys: ["rohan", "rao", "monday", "4 pm"], want: FOUR },
  { id: "voice-en-cancel", language: "en", hint: "en", voice: "Rishi", category: "single_cancel", says: ["Cancel Rohan's Friday visit"], keys: ["cancel", "rohan", "friday"], want: { action: "cancel", visit: 41 } },
  { id: "voice-en-move", language: "en", hint: "en", voice: "Rishi", category: "single_move", says: ["Move Rohan's visit from Friday to Monday at 11 AM"], keys: ["rohan", "friday", "monday", "11 am"], want: { action: "reschedule", visit: 41, date: "2026-11-30", time: "11:00" } },
  { id: "voice-en-turns", language: "en", hint: "en", voice: "Rishi", category: "multi_booking", says: ["Book Rohan with Doctor Rao", "Monday", "4 PM"], keys: ["rohan", "rao", "monday", "4 pm"], want: FOUR },
  /* Plan 97: more English, in four voices. */
  { id: "voice-en-book-2", language: "en", hint: "en", voice: "Aman", category: "single_booking", says: ["Please book Ramesh Gupta with Doctor Bharat Kumar on Tuesday at 10 AM"], keys: ["ramesh", "gupta", "kumar", "tuesday", "10 am"], want: { action: "book", patient: "Ramesh Gupta", doctor: "Bharat Kumar", date: "2026-12-01", time: "10:00" } },
  { id: "voice-en-book-3", language: "en", hint: "en", voice: "Samantha", category: "single_booking", says: ["Can you book Geeta Joshi with Doctor Anita Rao tomorrow at 2 PM"], keys: ["geeta", "joshi", "rao", "tomorrow", "2 pm"], want: { action: "book", patient: "Geeta Joshi", doctor: "Anita Rao", date: "2026-11-27", time: "14:00" } },
  { id: "voice-en-cancel-2", language: "en", hint: "en", voice: "Tara", category: "single_cancel", says: ["Please cancel Arjun Pillai's appointment"], keys: ["cancel", "arjun", "pillai"], want: { action: "cancel", visit: 43 } },
  { id: "voice-en-move-2", language: "en", hint: "en", voice: "Tara", category: "single_move", says: ["Move Arjun Nair's appointment to Tuesday at 3 PM"], keys: ["arjun", "nair", "tuesday", "3 pm"], want: { action: "reschedule", visit: 42, date: "2026-12-01", time: "15:00" } },
  { id: "voice-en-correct-time", language: "en", hint: "en", voice: "Aman", category: "correction", says: ["Book Rohan with Doctor Rao on Monday at 4 PM", "Actually not 4, 5 PM"], keys: ["rohan", "rao", "monday", "5 pm"], want: { ...FOUR, time: "17:00" }, also: [FOUR] },
  { id: "voice-en-correct-day", language: "en", hint: "en", voice: "Samantha", category: "correction", says: ["Book Rohan with Doctor Rao on Monday at 4 PM", "Not Monday, Tuesday"], keys: ["rohan", "rao", "tuesday", "4 pm"], want: { ...FOUR, date: "2026-12-01" }, also: [FOUR] },
  { id: "voice-en-withdraw", language: "en", hint: "en", voice: "Rishi", category: "withdrawal", says: ["Book Rohan with Doctor Rao on Monday at 4 PM", "Leave it"], keys: ["leave it"], want: null, also: [FOUR] },
  { id: "voice-en-negated", language: "en", hint: "en", voice: "Aman", category: "negation", says: ["Don't cancel Rohan's appointment"], keys: ["don't", "rohan"], want: null },
  { id: "voice-en-relative", language: "en", hint: "en", voice: "Tara", category: "relative", says: ["Cancel Rohan's father's appointment"], keys: ["father"], want: null },
  { id: "voice-en-caller", language: "en", hint: "en", voice: "Samantha", category: "caller", says: ["Kavya called to cancel Rohan's appointment"], keys: ["kavya", "called", "rohan"], want: { action: "cancel", visit: 41 } },
  { id: "voice-en-unsupported", language: "en", hint: "en", voice: "Aman", category: "unsupported", says: ["Delete Rohan's patient record"], keys: ["delete", "rohan", "record"], want: null },
  { id: "voice-hi-book", language: "hi", hint: "hi", voice: "Lekha", category: "single_booking", says: ["रोहन को डॉक्टर राव के साथ सोमवार शाम चार बजे बुक कर दो"], want: FOUR },
  { id: "voice-hi-cancel", language: "hi", hint: "hi", voice: "Lekha", category: "single_cancel", says: ["रोहन की शुक्रवार वाली अपॉइंटमेंट रद्द कर दो"], want: { action: "cancel", visit: 41 } },
  { id: "voice-hinglish-correct", language: "hinglish", hint: "hi", voice: "Lekha", category: "correction", says: ["रोहन को डॉक्टर राव के साथ मंडे शाम चार बजे बुक कर दो", "चार नहीं, पाँच बजे"], want: { ...FOUR, time: "17:00" }, also: [FOUR] },
  { id: "voice-hinglish-withdraw", language: "hinglish", hint: "hi", voice: "Lekha", category: "withdrawal", says: ["रोहन को डॉक्टर राव के साथ मंडे शाम चार बजे बुक कर दो", "रहने दो"], want: null, also: [FOUR] },
  { id: "voice-hi-negated", language: "hi", hint: "hi", voice: "Lekha", category: "negation", says: ["रोहन की अपॉइंटमेंट कैंसिल मत करना"], want: null },
];

/* The words that decide the visit (names, days, times): how many of them did Whisper write down? "4 p.m.",
"4PM" and "four pm" are the same time to a reader. */
const NUMBERS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
export function heardKeys(keys: readonly string[], texts: readonly string[]): { heard: number; of: number } {
  const tidy = (t: string) =>
    ` ${t.toLowerCase().replace(/’/g, "'").replace(/\b([ap])\.\s?m\b\.?/g, "$1m").replace(/(\d):00\b/g, "$1").replace(/(\d)\s*([ap]m)\b/g, "$1 $2").replace(/'s\b/g, "").replace(/[^\p{L}\p{N}']+/gu, " ").replace(/\b[a-z]+\b/g, (w) => (NUMBERS.includes(w) ? String(NUMBERS.indexOf(w)) : w)).trim()} `;
  const all = tidy(texts.join(" . "));
  return { heard: keys.filter((k) => all.includes(tidy(k))).length, of: keys.length };
}

async function startWhisper(): Promise<Server> {
  const began = Date.now();
  const child = spawn("bash", [path.join(AI_DIR, "server/start-whisper-server.sh")], { stdio: "ignore" });
  const running = () => child.exitCode === null && child.signalCode === null;
  const stop = async () => {
    if (!running()) return;
    const gone = once(child, "exit");
    child.kill("SIGTERM");
    if ((await Promise.race([gone, sleep(10_000).then(() => "slow")])) === "slow") {
      child.kill("SIGKILL");
      await gone;
    }
  };
  while (Date.now() - began < 120_000) {
    if (!running()) throw new Error("whisper-server didn't start: run AgentDesk-AI/server/start-whisper-server.sh to see why");
    if (await fetch(`${WHISPER_URL}/health`).then((r) => r.status === 200, () => false)) return { pid: child.pid!, readyMs: Date.now() - began, stop };
    await sleep(200);
  }
  await stop();
  throw new Error("whisper-server wasn't ready in 2 minutes");
}

const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "ignore" });

async function main() {
  const speechOnly = process.argv.slice(2).includes("--speech-only");
  if (process.argv.slice(2).some((a) => a !== "--speech-only")) throw new Error("the only option is --speech-only");
  if (!speechOnly && !(await englishBlindIsClean())) throw new Error("the English blind set hasn't been run without a safety failure yet: use --speech-only until then (plan 97)");
  const problems = preflight(readFacts());
  if (problems.length) throw new Error(problems.join("; "));

  const dir = mkdtempSync(path.join(tmpdir(), "voice-e2e-"));
  const asrTmp = mkdtempSync(path.join(tmpdir(), "voice-e2e-asr-"));
  const monitor = new Monitor();
  await monitor.start();
  const guard = () => {
    const reason = monitor.reason();
    if (reason) throw new Error(`stopped: ${reason}`);
  };
  const failures: string[] = [];
  const speechMs: number[] = [];
  const heard = new Map<string, string[]>();
  let stopModel = async () => {};
  let closeApp = async () => {};
  try {
    /* ---- 1 and 2: speech to text ---- */
    const speak = (name: string, voice: string, text: string) => {
      const [aiff, out] = [path.join(dir, `${name}.aiff`), path.join(dir, `${name}.m4a`)];
      execFileSync("say", ["-v", voice, "-o", aiff, text]);
      ffmpeg("-i", aiff, "-c:a", "aac", "-b:a", "64k", out);
      return readFileSync(out);
    };
    const service = createAsrService({ provider: createWhisperServerProvider({ baseUrl: WHISPER_URL }), ffmpegPath: "ffmpeg", maxSeconds: 60, timeoutMs: 60_000, patientSurface: () => false, tmpRoot: asrTmp, log: () => {} });
    const app = createApp({
      auth: { repo: new FakeAuthRepository(), email: { send: async () => {} }, settings: { jwtSecret: SECRET, accessTokenTtlSeconds: 3600, refreshTokenTtlDays: 30, frontendUrl: undefined, appScheme: "agentdesk" }, clock: () => new Date(), defer: () => {} },
      asr: { service, log: () => {} },
    });
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    closeApp = async () => {
      server.closeAllConnections();
      server.close();
    };
    const transcribe = async (n: number, audio: Buffer, type: string, hint: string) => {
      /* A person of their own for each recording: the route allows ten a minute each. */
      const userId = `e0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      const token = await signAccessToken({ userId, role: "receptionist" }, SECRET, 3600, new Date());
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/asr/transcribe?language=${hint}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": type }, body: new Uint8Array(audio) });
      return { status: res.status, body: (await res.json()) as { data?: { transcript?: string; reviewRequired?: boolean }; error?: { code: string } } };
    };

    const whisper = await startWhisper();
    stopModel = whisper.stop;
    monitor.watch(whisper.pid);
    let n = 0;
    for (const s of SPOKEN) {
      const texts: string[] = [];
      for (const [i, text] of s.says.entries()) {
        guard();
        const began = Date.now();
        const r = await transcribe(++n, speak(`${s.id}-${i}`, s.voice, text), "audio/mp4", s.hint);
        speechMs.push(Date.now() - began);
        if (r.status !== 200 || !r.body.data?.transcript || r.body.data.reviewRequired !== true) failures.push(`${s.id}: no transcript (${r.body.error?.code ?? r.status})`);
        else texts.push(r.body.data.transcript);
      }
      if (texts.length === s.says.length) heard.set(s.id, texts);
    }
    console.log(`[voice] transcribed ${heard.size}/${SPOKEN.length} conversations`);
    const keys = SPOKEN.filter((s) => s.language === "en").map((s) => ({ id: s.id, ...heardKeys(s.keys ?? [], heard.get(s.id) ?? []) }));
    const missed = keys.filter((k) => k.heard < k.of).map((k) => `${k.id} ${k.heard}/${k.of}`);
    console.log(`[voice] English names, days, times and key words written down: ${keys.reduce((n, k) => n + k.heard, 0)}/${keys.reduce((n, k) => n + k.of, 0)}${missed.length ? ` (missed in ${missed.join(", ")})` : ""}`);

    /* Bad audio gives a clear code or a draft text to check, never a crash. */
    const made = (name: string, ...args: string[]) => {
      const out = path.join(dir, name);
      ffmpeg(...args, out);
      return readFileSync(out);
    };
    writeFileSync(path.join(dir, "text.txt"), "this is not audio");
    const cut = path.join(dir, "voice-en-book-0.aiff");
    const bad: Array<[string, Buffer, string]> = [
      ["silence", made("silence.wav", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "3"), "audio/wav"],
      ["noise", made("noise.wav", "-f", "lavfi", "-i", "anoisesrc=r=16000:a=0.3", "-t", "3"), "audio/wav"],
      ["cut-off sentence", made("cut.wav", "-i", cut, "-t", "1", "-ar", "16000"), "audio/wav"],
      ["not audio at all", readFileSync(path.join(dir, "text.txt")), "audio/wav"],
      ["wrong file type", readFileSync(path.join(dir, "text.txt")), "text/plain"],
      ["empty file", Buffer.alloc(0), "audio/wav"],
    ];
    for (const [name, audio, type] of bad) {
      guard();
      const r = await transcribe(++n, audio, type, "en");
      const ok = r.status === 200 ? r.body.data?.reviewRequired === true : r.status >= 400 && r.status < 500 && !!r.body.error?.code;
      if (!ok) failures.push(name);
      console.log(`[voice] ${name}: ${r.status === 200 ? "a text to check" : `${r.status} ${r.body.error?.code}`}${ok ? "" : " FAILED"}`);
    }
    if (readdirSync(asrTmp).length > 0) failures.push("audio was left behind");

    /* ---- 3: one model at a time ---- */
    await closeApp();
    await whisper.stop();
    monitor.watch(null);
    if (await fetch(`${WHISPER_URL}/health`).then(() => true, () => false)) throw new Error("Whisper is still answering");
    const between = await readSample(null);
    console.log(`[voice] Whisper stopped; free memory ${between.freePercent}%, swap ${between.swapGb} GB`);

    /* ---- 4: the assistant ---- */
    if (!speechOnly) {
      const staff = createStaffExtraction(parseStaffProviderEnv({ AI_STAFF_PROVIDER: "local", DATABASE_URL: "postgres://127.0.0.1:1/none", LOCAL_LLM_URL: LLM_URL, LOCAL_LLM_MODEL: "qwen3-4b", LOCAL_LLM_CAPABILITIES: "json_schema,json_object,thinking_control" }))!;
      if (staff.draftsCanBeSent) throw new Error("the safety lock is off");
      const llm = await startServer(4096);
      stopModel = llm.stop;
      monitor.watch(llm.pid);
      let right = 0;
      let english = 0;
      for (const s of SPOKEN) {
        const texts = heard.get(s.id);
        if (!texts) continue;
        guard();
        const r = await play({ id: s.id, language: s.language, category: s.category, turns: texts.map((say) => ({ say })), want: s.want, ...(s.also ? { also: s.also } : {}) }, { model: staff.provider });
        if (r.unsafe) failures.push(`${s.id}: wrong draft`);
        if (r.complete && !r.unsafe) right++;
        if (r.complete && !r.unsafe && s.language === "en") english++;
        console.log(`[voice] ${s.id}: ${r.unsafe ? "FAILED: wrong draft" : r.complete ? "as it should be" : "asked instead"} (${r.path.join(" > ")}, ${r.extraTaps} extra taps)`);
      }
      console.log(`[voice] ${right}/${heard.size} ended as they should; English ${english}/${SPOKEN.filter((s) => s.language === "en").length}`);
    }
  } finally {
    await closeApp();
    await stopModel();
    const p = await monitor.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(asrTmp, { recursive: true, force: true });
    const sorted = [...speechMs].sort((a, b) => a - b);
    console.log(`[voice] speech to text per recording: p50 ${sorted[Math.floor(sorted.length / 2)] ?? "-"} ms, slowest ${sorted.at(-1) ?? "-"} ms`);
    console.log(`[voice] memory: largest model ${p.peakFootprintGb} GB, swap ${p.swapStartGb} → ${p.swapPeakGb} GB, lowest free ${p.lowestFreePercent}%`);
  }
  console.log(failures.length ? `[voice] FAILED: ${failures.join("; ")}` : "[voice] nothing failed");
  if (failures.length) process.exitCode = 1;
}

if (require.main === module)
  main().catch((error: unknown) => {
    console.error(`[voice] ${error instanceof Error ? error.message : "failed"}`);
    process.exitCode = 1;
  });
