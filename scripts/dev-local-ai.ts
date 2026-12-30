/* Plan 96: the web app with the staff assistant on the local Qwen model. Development only.

  npm run dev:local-ai                  then open http://localhost:8081; Ctrl-C stops everything
  npm run dev:local-ai -- --patient     the patient assistant instead (plan 98); staff have no Ask AI then
  npm run dev:local-ai -- --doctor      a doctor's summary instead (plan 99)
  npm run dev:local-ai -- --all         all three at once, sharing the one model (plan 100)
  npm run dev:local-ai -- --all --unlock     the same with every lock open, and the microphone (plan 104)
  npm run dev:local-ai -- --all --unlock --no-mic     without Whisper, when memory is short
  add --both-loaded at the end          Whisper and Qwen loaded together, as in plan 104 (to compare)

Starts a throwaway PostgreSQL with made-up records, llama-server, the backend and the web app, all on
this computer. The backend gets only the settings listed in backendEnv: no Supabase, no
speech-to-text, and backend/.env isn't read. Drafts from the local model can't be sent or confirmed.

The backend loads the models itself, one at a time, when they are needed (plan 105).

--unlock: they can, doctors can ask questions, and the microphone uses Whisper. Changes go to the throwaway
database only: the backend refuses AI_TEST_UNLOCK with any other. Qwen needs about 3.3 GB, so close other apps;
everything stops by itself when memory runs low. */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "pg";
import { cleanUpLeftovers } from "../src/services/ai-runtime/model-process";
import { hashPassword } from "../src/utils/password";
import { ensureSupabaseRoles, migrationFiles, readSql, SUPABASE_STUBS } from "../test/pg/harness";
import { doctorSeedSql, DOCTOR_LOGINS, PATIENT_LOGINS, seedSql, STAFF } from "./dev-local-ai-seed";
import { LIMITS, LLM_URL, Monitor, preflight, readFacts, startServer, startWhisper, WHISPER_URL } from "./llm-lab";

const BACKEND = path.resolve(__dirname, "..");
const FRONTEND = path.resolve(BACKEND, "../frontend");
export const API = "http://localhost:3000";
export const WEB = "http://localhost:8081";

type Env = Record<string, string>;
/* Only what a program needs to run. Nothing else from the shell gets through, a key included. */
export const baseEnv = (shell: NodeJS.ProcessEnv): Env => ({ PATH: shell.PATH ?? "/usr/bin:/bin", HOME: shell.HOME ?? "/", TMPDIR: shell.TMPDIR ?? "/tmp", LC_ALL: "en_US.UTF-8" });

export type Mode = "staff" | "patient" | "doctor" | "all";
const serves = (mode: Mode, who: Mode) => mode === who || mode === "all";
export const backendEnv = (shell: NodeJS.ProcessEnv, db: { port: number; password: string; caPath: string }, mode: Mode = "staff", unlock = false, mic = unlock, managed = true): Env => ({
  ...baseEnv(shell),
  PORT: "3000",
  DATABASE_URL: `postgresql://agentdesk_app:${db.password}@127.0.0.1:${db.port}/agentdesk_local`,
  DATABASE_CA_CERT_PATH: db.caPath,
  JWT_SECRET: randomBytes(32).toString("hex"),
  RESEND_API_KEY: "re_local_no_email", // required by the server, but not a real key: no email is delivered
  EMAIL_FROM: "AgentDesk <no-reply@agentdesk.test>",
  CORS_ALLOWED_ORIGINS: `${WEB},http://127.0.0.1:8081`,
  ...(serves(mode, "patient") ? { AI_PATIENT_ASSISTANT: "1" } : {}),
  LOCAL_LLM_URL: LLM_URL,
  LOCAL_LLM_MODEL: "qwen3-4b",
  LOCAL_LLM_CAPABILITIES: "json_schema,json_object,thinking_control",
  ...(managed ? { AI_MANAGED_MODELS: "1" } : {}),
  ...(unlock ? { AI_TEST_UNLOCK: "1", ...(mic ? { ASR_URL: WHISPER_URL } : {}) } : {}),
});

/* These win over frontend/.env. */
export const webEnv = (shell: NodeJS.ProcessEnv, patients = false): Env => ({
  ...baseEnv(shell),
  EXPO_PUBLIC_API_URL: API,
  EXPO_PUBLIC_AI_ASSISTANT: "1",
  EXPO_PUBLIC_PATIENT_AI: patients ? "1" : "0",
  EXPO_PUBLIC_DEMO_DATA: "0",
  EXPO_NO_TELEMETRY: "1",
});

/* Battery power only makes the model's timings unfair, which doesn't matter here. */
export const blockers = (problems: readonly string[]): string[] => problems.filter((p) => !/plugged in/.test(p));

function postgresBin(): string {
  const found = [process.env.PG_BIN, "/opt/homebrew/opt/postgresql@14/bin", "/usr/local/opt/postgresql@14/bin"].find((d) => d && existsSync(path.join(d, "initdb")));
  if (!found) throw new Error("PostgreSQL 14 wasn't found. Set PG_BIN to the folder that holds initdb");
  return found;
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer().once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
const listening = (port: number) => {
  try {
    return execFileSync("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" }).trim() !== "";
  } catch {
    return false; // lsof exits with 1 when nothing listens
  }
};

/* Plan 105: the backend stops its model at the usual limits (services/ai-runtime/memory.ts). This one stops the
whole app, so it comes later. */
export const LAST_RESORT = Object.freeze({ swapGrowthGb: 2.5, freePercent: 5, lowForMs: 60_000 });

const running = (c: ChildProcess) => c.exitCode === null && c.signalCode === null;
/* Each part has its own process group, so Ctrl-C reaches this script first and children don't stay behind. */
async function stopGroup(c: ChildProcess, signal: NodeJS.Signals) {
  const send = (s: NodeJS.Signals) => {
    try {
      process.kill(-c.pid!, s);
    } catch {}
  };
  if (c.pid === undefined) return;
  send(signal);
  for (let i = 0; i < 100 && running(c); i++) await sleep(100);
  send("SIGKILL");
}

export function readOptions(all: readonly string[]): { mode: Mode; unlock: boolean; mic: boolean; managed: boolean } {
  const managed = all.at(-1) !== "--both-loaded";
  const options = managed ? all : all.slice(0, -1);
  const unlock = options[0] === "--all" && options[1] === "--unlock" && (options.length === 2 || (options.length === 3 && options[2] === "--no-mic"));
  if (!unlock && (options.length > 1 || !["--patient", "--doctor", "--all"].includes(options[0] ?? "--all"))) throw new Error("the only options are --patient, --doctor and --all, one at a time, and --all --unlock [--no-mic], each with --both-loaded at the end if wanted");
  return { mode: (options[0]?.slice(2) ?? "staff") as Mode, unlock, mic: unlock && options.length === 2, managed };
}

async function main() {
  const { mode, unlock, mic, managed } = readOptions(process.argv.slice(2));
  const patients = serves(mode, "patient");
  /* Before the checks below, which refuse to start next to a running model. */
  const left = await cleanUpLeftovers();
  if (left) console.log(`[local] stopped ${left} model(s) left behind by an earlier run`);
  const problems = blockers(preflight(readFacts()));
  for (const port of [3000, 8080, 8081, ...(mic ? [8090] : [])]) if (listening(port)) problems.push(`port ${port} is in use: stop what runs there first (Docker, or another backend or web app)`);
  if (!existsSync(path.join(FRONTEND, "node_modules/.bin/expo"))) problems.push("the web app isn't installed: run npm install in frontend/");
  if (problems.length) throw new Error(problems.join("; "));
  const bin = postgresBin();

  const dir = mkdtempSync(path.join(tmpdir(), "agentdesk-local-"));
  chmodSync(dir, 0o700);
  const stops: Array<() => Promise<unknown>> = [];
  let ending: Promise<void> | undefined;
  const end = (why: string, code: number) =>
    (ending ??= (async () => {
      console.log(`\n[local] ${why}. Stopping everything...`);
      for (const stop of stops.reverse()) await stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
      console.log("[local] stopped; the made-up database is deleted");
      process.exit(code);
    })());
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(s, () => void end("asked to stop", 0));

  /* `show` prints the part's output; otherwise its last lines appear only if it stops by itself. */
  const part = (name: string, file: string, args: string[], cwd: string, env: Env, signal: NodeJS.Signals, show = false) => {
    if (ending) throw new Error("stopping");
    const child = spawn(file, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    for (const out of [child.stdout, child.stderr])
      out.on("data", (d: Buffer) => {
        tail = (tail + d.toString()).slice(-2000);
        if (show && !ending) process.stdout.write(d);
      });
    child.once("error", () => void end(`${name} couldn't be started`, 1));
    child.once("exit", () => {
      if (!ending) console.error(show ? "" : tail);
      void end(`${name} stopped by itself`, 1);
    });
    stops.push(() => stopGroup(child, signal));
  };
  const until = async (name: string, ready: () => Promise<boolean>, seconds: number) => {
    for (const began = Date.now(); Date.now() - began < seconds * 1000; await sleep(200)) if (!ending && (await ready().catch(() => false))) return;
    throw new Error(`${name} wasn't ready in ${seconds} seconds`);
  };

  try {
    /* Built and finished before Qwen loads: Expo's development server and Qwen together don't fit in 8 GB. */
    console.log("[local] 1/4 building the web app (a few minutes)");
    const web = path.join(dir, "web");
    mkdirSync(web);
    await new Promise<void>((resolve, reject) => {
      const build = spawn(path.join(FRONTEND, "node_modules/.bin/expo"), ["export", "--platform", "web", "--clear", "--output-dir", path.join(web, "dist")], { cwd: FRONTEND, env: { ...webEnv(process.env, patients), CI: "1" }, detached: true, stdio: ["ignore", "ignore", "pipe"] });
      let tail = "";
      build.stderr.on("data", (d: Buffer) => (tail = (tail + d.toString()).slice(-2000)));
      stops.push(() => stopGroup(build, "SIGTERM"));
      build.once("error", reject);
      build.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`the web app couldn't be built: ${tail.trim()}`))));
    });
    copyFileSync(path.join(FRONTEND, "server.js"), path.join(web, "server.js"));
    symlinkSync(path.join(FRONTEND, "node_modules"), path.join(web, "node_modules"));

    const monitor = new Monitor(undefined, 3000, managed ? LAST_RESORT : LIMITS);
    await monitor.start();
    setInterval(() => {
      const reason = monitor.reason();
      if (reason) void end(`too little memory: ${reason}`, 1);
    }, 3000).unref();

    console.log("[local] 2/4 database with made-up records");
    const [data, key, cert] = [path.join(dir, "data"), path.join(dir, "server.key"), path.join(dir, "server.pem")];
    const quiet = { env: baseEnv(process.env), stdio: "ignore" as const };
    execFileSync(path.join(bin, "initdb"), ["-D", data, "-U", "postgres", "-A", "trust", "-E", "UTF8", "--locale=C"], quiet);
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert], quiet);
    chmodSync(key, 0o600);
    const port = await freePort();
    /* The superuser only through the private folder's socket; over the network address only the app's own
    role, encrypted and with a password. */
    writeFileSync(path.join(data, "pg_hba.conf"), "local all postgres trust\nhostssl agentdesk_local agentdesk_app 127.0.0.1/32 scram-sha-256\n");
    appendFileSync(path.join(data, "postgresql.conf"), `\nlisten_addresses = '127.0.0.1'\nport = ${port}\nunix_socket_directories = '${dir}'\nssl = on\nssl_cert_file = '${cert}'\nssl_key_file = '${key}'\npassword_encryption = 'scram-sha-256'\nfsync = off\n`);
    part("the database", path.join(bin, "postgres"), ["-D", data], dir, baseEnv(process.env), "SIGINT");
    const sql = async (database: string, text: string) => {
      const client = new Client({ host: dir, port, user: "postgres", database });
      await client.connect();
      try {
        await client.query(text);
      } finally {
        await client.end();
      }
    };
    await until("the database", () => sql("postgres", "select 1").then(() => true), 30);
    await sql("postgres", "create database agentdesk_local");
    await ensureSupabaseRoles(`postgresql://postgres@/postgres?host=${encodeURIComponent(dir)}&port=${port}`);
    await sql("agentdesk_local", SUPABASE_STUBS);
    for (const file of migrationFiles()) await sql("agentdesk_local", readSql(file));
    const dbPassword = randomBytes(24).toString("hex");
    await sql("agentdesk_local", `alter role agentdesk_app login password '${dbPassword}'`);
    const password = `Local-${randomBytes(5).toString("hex")}`;
    await sql("agentdesk_local", seedSql(await hashPassword(password), new Date()));
    if (serves(mode, "doctor") || patients) await sql("agentdesk_local", doctorSeedSql(new Date()));

    if (managed) console.log(`[local] 3/4 the backend loads the models when they are needed, one at a time`);
    else {
      console.log("[local] 3/4 Qwen (about 3 GB of memory)");
      const starting = startServer(4096);
      stops.push(async () => (await starting).stop()); // also when stopped while it is still loading
      const model = await starting;
      monitor.watch(model.pid);
      setInterval(() => {
        try {
          process.kill(model.pid, 0);
        } catch {
          void end("Qwen stopped by itself", 1);
        }
      }, 2000).unref();
      if (mic) {
        console.log("[local]     Whisper (about 1 GB more)");
        const speech = startWhisper();
        stops.push(async () => (await speech).stop());
        await speech;
      }
    }

    console.log("[local] 4/4 backend and web app");
    part("the backend", process.execPath, [require.resolve("tsx/cli"), "src/index.ts"], BACKEND, backendEnv(process.env, { port, password: dbPassword, caPath: cert }, mode, unlock, mic, managed), "SIGTERM", true);
    await until("the backend", () => fetch(`${API}/api/v1/health`).then((r) => r.ok), 60);
    /* The first message makes the model read its whole instruction, which can take longer than a turn may. */
    const call = async (url: string, body: unknown, token?: string) => {
      const r = await fetch(`${API}/api/v1${url}`, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      if (!r.ok) throw new Error(`the first check failed: ${url.split("/")[1]} answered ${r.status}`);
      return (await r.json()) as { data: Record<string, any> };
    };
    const { data: login } = await call("/auth/signin", { email: mode === "doctor" ? DOCTOR_LOGINS[0].email : mode === "patient" ? PATIENT_LOGINS[0].email : STAFF[1].email, password });
    if (mode === "doctor") await call(`/patients/${DOCTOR_LOGINS[0].patientId}/ai-summary`, undefined, login.tokens.accessToken);
    else {
      const { data: chat } = await call("/ai/conversations", { surface: mode === "patient" ? "patient" : "staff" }, login.tokens.accessToken);
      await call(`/ai/conversations/${chat.id}/messages`, { clientMessageId: randomUUID(), version: chat.version, text: "Good morning" }, login.tokens.accessToken);
    }

    part("the web app", process.execPath, ["server.js"], web, { ...webEnv(process.env, patients), NODE_ENV: "production", PORT: "8081" }, "SIGTERM");
    await until("the web app", () => fetch(WEB).then((r) => r.ok), 60);

    const logins = [
      ...(serves(mode, "staff") ? [`Receptionist: ${STAFF[2].email}`, `Admin:        ${STAFF[0].email}`, ...(unlock ? [`Second admin: ${STAFF[1].email}`] : [])] : []),
      ...(serves(mode, "patient") ? [`Patient with two visits: ${PATIENT_LOGINS[0].email}`, `Patient with one visit:  ${PATIENT_LOGINS[1].email}`] : []),
      ...(serves(mode, "doctor") ? DOCTOR_LOGINS.map((d) => `${d.about}: ${d.email}`) : []),
    ].map((line) => `[local]   ${line}`).join("\n");
    console.log(`
[local] Ready: ${WEB}
${logins}
[local]   Password:     ${password}   (new at every start)
[local] Ask AI answers with Qwen on this Mac. The hosted database ${mic ? "is off; the microphone uses Whisper on this Mac" : "and the microphone are off"}.
[local] ${unlock ? "ALL AI LOCKS ARE OPEN: a confirmed or approved change is saved in the made-up database" : mode === "all" ? "Drafts can't be sent or confirmed" : mode === "doctor" ? "Open Patients, then Ask AI on a patient" : patients ? "A prepared change is shown without a Confirm button" : "Drafts can't be sent for approval"}. Ctrl-C stops everything.
`);
  } catch (error) {
    await end(error instanceof Error ? error.message : "failed", 1);
  }
}

if (require.main === module)
  main().catch((error: unknown) => {
    console.error(`[local] ${error instanceof Error ? error.message : "failed"}`);
    process.exitCode = 1;
  });
