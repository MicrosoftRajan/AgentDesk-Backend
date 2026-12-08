/* Plan 46a — live-update end-to-end check against a running API that points at the STAGING project.

It signs in five staging test accounts, opens five live sockets, then drives real REST writes and
checks who hears what:

  patient A books with doctor X  → receptionist, doctor X, patient A hear appointment.changed;
                                    patient B and doctor Y do not; everyone hears slots.changed
  receptionist reschedules it    → the same three hear the old and the new ID
  patient A cancels it           → the same three hear it
  (if doctor X has a free slot today) receptionist books it for A, doctor X starts and completes
  it → A and the front desk hear each change, and A hears notifications.changed

It writes appointments, so it refuses to run unless every guard passes. It only talks to the API
(never to the database), never reads .env, and prints IDs and pass/fail only: no names, emails,
phones or tokens.

Usage (start the line with a space to keep it out of shell history):
   LIVE_E2E_STAGING=yes API_URL=http://localhost:3000 \
   E2E_PATIENT_A=<email> E2E_PATIENT_B=<email> E2E_RECEPTION=<email> \
   E2E_DOCTOR_X=<email> E2E_DOCTOR_Y=<email> E2E_PASSWORD=<shared test password> \
   npx tsx scripts/live-e2e.ts
*/
import { WebSocket } from "ws";

type Json = Record<string, any>;

function refuse(reason: string): never {
  console.error(`live-e2e: refused: ${reason}`);
  process.exit(2);
}

// ---- Guards -------------------------------------------------------------------------------------
if (process.env.CI) refuse("CI is set");
if (process.env.NODE_ENV === "production") refuse("NODE_ENV is production");
if (process.env.LIVE_E2E_STAGING !== "yes") refuse("set LIVE_E2E_STAGING=yes to confirm the API is running against the staging project");
const API_URL = process.env.API_URL ?? "http://localhost:3000";
const api = new URL(API_URL);
if (!["localhost", "127.0.0.1"].includes(api.hostname)) refuse("API_URL must be a local API (localhost or 127.0.0.1)");
const LIVE_URL = `${API_URL.replace(/^http/, "ws")}/api/v1/live`;

const ACCOUNTS = {
  patientA: process.env.E2E_PATIENT_A,
  patientB: process.env.E2E_PATIENT_B,
  reception: process.env.E2E_RECEPTION,
  doctorX: process.env.E2E_DOCTOR_X,
  doctorY: process.env.E2E_DOCTOR_Y,
} as const;
type Who = keyof typeof ACCOUNTS;
const PASSWORD = process.env.E2E_PASSWORD;
for (const [who, email] of Object.entries(ACCOUNTS)) if (!email) refuse(`E2E_${who.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()} is empty`);
if (!PASSWORD) refuse("E2E_PASSWORD is empty");

// ---- Helpers ------------------------------------------------------------------------------------
const results: Array<{ check: string; ok: boolean }> = [];
function check(name: string, ok: boolean) {
  results.push({ check: name, ok });
}

async function rest(token: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; data: Json; code?: string }> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${API_URL}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = (await res.json().catch(() => ({}))) as Json;
  return { status: res.status, data: json.data ?? {}, code: json.error?.code };
}

async function signIn(who: Who): Promise<string> {
  const res = await rest(null, "POST", "/auth/signin", { email: ACCOUNTS[who], password: PASSWORD });
  if (res.status !== 200) refuse(`sign-in failed for ${who} (${res.status} ${res.code ?? ""})`);
  return res.data.tokens.accessToken as string;
}

async function openLive(token: string) {
  const ws = new WebSocket(LIVE_URL);
  const events: Json[] = [];
  let ready!: () => void;
  const isReady = new Promise<void>((r) => (ready = r));
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString()) as Json;
    if (msg.type === "ready") ready();
    else events.push(msg);
  });
  ws.on("error", () => {});
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ type: "auth", token }));
  await Promise.race([isReady, new Promise((_, reject) => setTimeout(() => reject(new Error("no ready")), 5_000))]);
  return { ws, events };
}

const settle = () => new Promise((r) => setTimeout(r, 750));
const todayInIndia = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
function addDays(date: string, days: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function firstFreeSlot(token: string, doctorId: string, fromDate: string, days: number): Promise<{ date: string; startTime: string } | null> {
  for (let i = 0; i < days; i++) {
    const date = addDays(fromDate, i);
    const res = await rest(token, "GET", `/doctors/${doctorId}/availability?date=${date}`);
    const slot = (res.data.slots as Json[] | undefined)?.[0];
    if (slot) return { date, startTime: slot.startTime as string };
  }
  return null;
}

// ---- Run ----------------------------------------------------------------------------------------
async function main() {
  const tokens = {} as Record<Who, string>;
  for (const who of Object.keys(ACCOUNTS) as Who[]) tokens[who] = await signIn(who);

  const doctorX = (await rest(tokens.doctorX, "GET", "/doctors/me")).data.doctor?.id as string | undefined;
  const doctorY = (await rest(tokens.doctorY, "GET", "/doctors/me")).data.doctor?.id as string | undefined;
  const patientA = (await rest(tokens.patientA, "GET", "/patients/me")).data.patient?.id as string | undefined;
  if (!doctorX || !doctorY || !patientA) refuse("doctor X, doctor Y and patient A need doctor / patient records in staging");
  if (doctorX === doctorY) refuse("doctor X and doctor Y must be different doctors");

  const live = {} as Record<Who, Awaited<ReturnType<typeof openLive>>>;
  for (const who of Object.keys(ACCOUNTS) as Who[]) live[who] = await openLive(tokens[who]);
  const changed = (who: Who) => live[who].events.filter((e) => e.type === "appointment.changed").map((e) => e.appointmentId as string);
  const clear = () => Object.values(live).forEach((c) => c.events.splice(0));
  const sees = ["patientA", "doctorX", "reception"] as const;
  const blind = ["patientB", "doctorY"] as const;

  // 1. Patient books.
  const slot = await firstFreeSlot(tokens.patientA, doctorX, addDays(todayInIndia(), 1), 14);
  if (!slot) refuse("doctor X has no free slot in the next 14 days");
  const booked = await rest(tokens.patientA, "POST", "/appointments", { doctorId: doctorX, ...slot });
  check("patient books (201)", booked.status === 201);
  const firstId = booked.data.appointment?.id as string;
  await settle();
  for (const who of sees) check(`book: ${who} hears appointment.changed`, changed(who).includes(firstId));
  for (const who of blind) check(`book: ${who} does NOT hear it`, changed(who).length === 0);
  for (const who of Object.keys(ACCOUNTS) as Who[]) {
    check(`book: ${who} hears slots.changed`, live[who].events.some((e) => e.type === "slots.changed" && e.doctorId === doctorX && e.date === slot.date));
  }
  const wire = JSON.stringify(Object.values(live).flatMap((c) => c.events));
  check("wire carries no emails", !Object.values(ACCOUNTS).some((email) => email && wire.includes(email)));
  check("wire carries no routing fields", !/ProfileId|requestedBy|userId/.test(wire));
  // Patient B cannot read it over REST either.
  check("patient B cannot GET patient A's visit (404)", (await rest(tokens.patientB, "GET", `/appointments/${firstId}`)).status === 404);
  check("doctor Y cannot GET doctor X's visit (404)", (await rest(tokens.doctorY, "GET", `/appointments/${firstId}`)).status === 404);
  clear();

  // 2. Receptionist reschedules.
  const later = await firstFreeSlot(tokens.reception, doctorX, addDays(slot.date, 1), 14);
  let currentId = firstId;
  if (later) {
    const moved = await rest(tokens.reception, "POST", `/appointments/${firstId}/reschedule`, later);
    check("receptionist reschedules (201)", moved.status === 201);
    currentId = moved.data.appointment?.id as string;
    await settle();
    for (const who of sees) check(`reschedule: ${who} hears old and new`, changed(who).includes(firstId) && changed(who).includes(currentId));
    for (const who of blind) check(`reschedule: ${who} does NOT hear it`, changed(who).length === 0);
    clear();
  } else {
    check("reschedule: SKIPPED (no later free slot)", true);
  }

  // 3. Patient cancels.
  const cancelled = await rest(tokens.patientA, "POST", `/appointments/${currentId}/cancel`, {});
  check("patient cancels (200)", cancelled.status === 200);
  await settle();
  for (const who of sees) check(`cancel: ${who} hears it`, changed(who).includes(currentId));
  for (const who of blind) check(`cancel: ${who} does NOT hear it`, changed(who).length === 0);
  clear();

  // 4. Doctor visit flow, only when doctor X has a free slot today (start needs today).
  const today = await firstFreeSlot(tokens.reception, doctorX, todayInIndia(), 1);
  if (today) {
    const visit = await rest(tokens.reception, "POST", "/appointments", { patientId: patientA, doctorId: doctorX, ...today });
    check("receptionist books today's visit for A (201)", visit.status === 201);
    const visitId = visit.data.appointment?.id as string;
    await settle();
    check("today: patient A sees the receptionist's booking", changed("patientA").includes(visitId));
    clear();
    const started = await rest(tokens.doctorX, "PATCH", `/appointments/${visitId}/status`, { status: "in_consultation" });
    check("doctor starts the visit (200)", started.status === 200);
    const completed = await rest(tokens.doctorX, "PATCH", `/appointments/${visitId}/status`, { status: "completed" });
    check("doctor completes the visit (200)", completed.status === 200);
    await settle();
    for (const who of ["patientA", "reception"] as const) check(`visit: ${who} hears the status changes`, changed(who).filter((id) => id === visitId).length >= 2);
    check("visit: patient A hears notifications.changed", live.patientA.events.some((e) => e.type === "notifications.changed"));
    for (const who of blind) check(`visit: ${who} does NOT hear it`, changed(who).length === 0);
  } else {
    check("doctor visit flow: SKIPPED (doctor X has no free slot left today)", true);
  }

  for (const c of Object.values(live)) c.ws.close();
}

main()
  .catch((error: unknown) => {
    check(`run finished without error (${error instanceof Error ? error.message : "unknown"})`, false);
  })
  .finally(() => {
    const width = Math.max(...results.map((r) => r.check.length));
    for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.check.padEnd(width)}`);
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failed}/${results.length} passed`);
    process.exit(failed ? 1 : 0);
  });
