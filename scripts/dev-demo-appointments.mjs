#!/usr/bin/env node
// =============================================================================================
// dev-demo-appointments.mjs — Option B of plan 32 §4.2: book, reschedule and cancel demo visits
// THROUGH THE API ONLY (prompts/32-demo-doctors-and-appointments.md, revision 3, checkpoint G).
//
//    DEMO_EMAIL=demo.patient@agentdesk.invalid DEMO_PASSWORD='…' API_URL=http://localhost:3001 \
//      node backend/scripts/dev-demo-appointments.mjs
//
// Guards before the first write: API_URL is exactly http://localhost:3001; exactly one sign-in,
// as exactly demo.patient@agentdesk.invalid, never retried; all six fixed demo doctor IDs are
// listed by GET /doctors (they exist only where the guarded seed ran); the patient has no
// scheduled visits yet (so a second run never doubles the demo). Reads no env file. Prints
// appointment IDs and statuses only. Free slots come from GET /doctors/:id/availability.
// =============================================================================================

const DEMO_API = "http://localhost:3001";
const DEMO_EMAIL = "demo.patient@agentdesk.invalid";
const DEMO_DOCTORS = {
  testPhysician: "00000000-0000-4000-8000-00000000d0c2",
  ashaMenon: "00000000-0000-4000-8000-00000000d0c4",
  vikramRao: "00000000-0000-4000-8000-00000000d0c6",
  nehaKapoor: "00000000-0000-4000-8000-00000000d0c8",
  arjunIyer: "00000000-0000-4000-8000-00000000d0ca",
  fatimaShaikh: "00000000-0000-4000-8000-00000000d0cc",
};

function refuse(message) {
  console.error(`dev-demo-appointments: refused: ${message}`);
  process.exit(2);
}

function fail(message) {
  console.error(`dev-demo-appointments: stopped: ${message}`);
  process.exit(1);
}

// ---- Guards that need no network ------------------------------------------------------------
const apiUrl = process.env.API_URL ?? "";
const email = process.env.DEMO_EMAIL ?? "";
const password = process.env.DEMO_PASSWORD ?? "";
if (process.env.CI) refuse("CI is set");
if (apiUrl !== DEMO_API) refuse(`API_URL must be exactly ${DEMO_API}`);
if (email !== DEMO_EMAIL) refuse(`DEMO_EMAIL must be exactly ${DEMO_EMAIL}`);
if (!password) refuse("DEMO_PASSWORD is empty");

let token = "";

async function call(method, path, body) {
  const response = await fetch(`${DEMO_API}/api/v1${path}`, {
    method,
    headers: {
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json().catch(() => null);
  return { status: response.status, data: json?.data, error: json?.error };
}

/** Clinic date (Asia/Kolkata) as YYYY-MM-DD, plus whole days. */
function clinicDate(offsetDays = 0) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

/** The first free server slot for a doctor from tomorrow on, skipping `exclude` ("date startTime"). */
async function firstFreeSlot(doctorId, exclude = new Set()) {
  for (let offset = 1; offset <= 30; offset++) {
    const date = clinicDate(offset);
    const res = await call("GET", `/doctors/${doctorId}/availability?date=${date}`);
    if (res.status !== 200) fail(`availability returned ${res.status}`);
    const slot = res.data.slots.find((s) => !exclude.has(`${date} ${s.startTime}`));
    if (slot) return { date, startTime: slot.startTime.slice(0, 5) };
  }
  fail("no free slot in the next 30 days");
}

async function book(doctorId) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const slot = await firstFreeSlot(doctorId);
    const res = await call("POST", "/appointments", { doctorId, ...slot, reason: "Demo booking (DEV)" });
    if (res.status === 201) return res.data.appointment;
    if (res.error?.code !== "SLOT_NOT_AVAILABLE") fail(`booking returned ${res.status} ${res.error?.code ?? ""}`);
  }
  fail("booking kept hitting taken slots");
}

// ---- One sign-in ------------------------------------------------------------------------------
const signin = await call("POST", "/auth/signin", { email, password });
if (signin.status !== 200) fail(`sign-in returned ${signin.status} (not retried)`);
if (signin.data?.user?.email !== DEMO_EMAIL || signin.data?.user?.role !== "patient") refuse("signed-in account is not the demo patient");
token = signin.data.tokens.accessToken;

// ---- Guards that need the API -------------------------------------------------------------------
const doctors = await call("GET", "/doctors?pageSize=100");
if (doctors.status !== 200) fail(`GET /doctors returned ${doctors.status}`);
const listed = new Set(doctors.data.doctors.map((d) => d.id));
if (!Object.values(DEMO_DOCTORS).every((id) => listed.has(id))) refuse("the six demo doctors are not all listed; this is not the seeded dev database");

const scheduled = await call("GET", "/appointments/mine?status=scheduled&pageSize=100");
if (scheduled.status !== 200) fail(`GET /appointments/mine returned ${scheduled.status}`);
if (scheduled.data.appointments.length > 0) refuse(`the demo patient already has ${scheduled.data.appointments.length} scheduled visit(s); not adding more`);

// ---- The five API calls -------------------------------------------------------------------------
const asha = await book(DEMO_DOCTORS.ashaMenon);
console.log(`booked      ${asha.id}  ${asha.status}  Asha Menon`);
const arjun = await book(DEMO_DOCTORS.arjunIyer);
console.log(`booked      ${arjun.id}  ${arjun.status}  Arjun Iyer`);
const neha = await book(DEMO_DOCTORS.nehaKapoor);
console.log(`booked      ${neha.id}  ${neha.status}  Neha Kapoor`);

const nehaNext = await firstFreeSlot(DEMO_DOCTORS.nehaKapoor, new Set([`${neha.date} ${neha.startTime}`]));
const moved = await call("POST", `/appointments/${neha.id}/reschedule`, nehaNext);
if (moved.status !== 200 && moved.status !== 201) fail(`reschedule returned ${moved.status} ${moved.error?.code ?? ""}`);
console.log(`rescheduled ${neha.id} -> ${moved.data.appointment.id}  ${moved.data.appointment.status}`);

const cancelled = await call("POST", `/appointments/${arjun.id}/cancel`, {});
if (cancelled.status !== 200) fail(`cancel returned ${cancelled.status} ${cancelled.error?.code ?? ""}`);
console.log(`cancelled   ${arjun.id}  ${cancelled.data.appointment.status}`);

console.log("done: 2 upcoming, 1 moved, 1 cancelled");
