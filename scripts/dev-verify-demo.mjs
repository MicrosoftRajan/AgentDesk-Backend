#!/usr/bin/env node
// =============================================================================================
// dev-verify-demo.mjs — automated checks against the DEV backend only (plan 32 §7b, checkpoint I).
//
//    DEMO_EMAIL=demo.patient@agentdesk.invalid DEMO_PASSWORD='…' API_URL=http://localhost:3001 \
//      node backend/scripts/dev-verify-demo.mjs [--with-ownership-check]
//
// Uses ONE demo patient and ONE sign-in. Writes through the API only: 1 booking, 1 reschedule,
// 1 cancel — the visit it creates ends cancelled. The optional --with-ownership-check also signs up
// exactly demo.ownership@agentdesk.invalid (password from DEMO_OWNERSHIP_PASSWORD) and creates its
// patient record; dev-cleanup-demo-data.sql removes that exact account. Reads no env file.
// Prints PASS/FAIL lines only; exits 1 if any check fails.
// =============================================================================================

const DEMO_API = "http://localhost:3001";
const DEMO_EMAIL = "demo.patient@agentdesk.invalid";
const OWNERSHIP_EMAIL = "demo.ownership@agentdesk.invalid";
const PAST_VISITS = ["00000000-0000-4000-8000-00000000d0ce", "00000000-0000-4000-8000-00000000d0cf"];

// Section 3 of the plan: what the seed stores. Days: 0 = Sunday … 6 = Saturday.
const EXPECTED = [
  { key: "Test Physician", id: "00000000-0000-4000-8000-00000000d0c2", specialization: "General Medicine", qualification: "MBBS (test data)", experienceYears: 8, fee: 500,
    days: [1, 2, 3, 4, 5, 6], blocks: [["09:00", "13:00"], ["15:00", "18:00"]], slot: 15, perDay: 28 },
  { key: "Asha Menon", id: "00000000-0000-4000-8000-00000000d0c4", specialization: "Paediatrics", qualification: "MBBS, MD Paediatrics (test data)", experienceYears: 11, fee: 600,
    days: [1, 2, 3, 4, 5], blocks: [["10:00", "14:00"]], slot: 15, perDay: 16 },
  { key: "Vikram Rao", id: "00000000-0000-4000-8000-00000000d0c6", specialization: "Cardiology", qualification: "MBBS, DM Cardiology (test data)", experienceYears: 15, fee: 1200,
    days: [1, 3, 5], blocks: [["16:00", "20:00"]], slot: 30, perDay: 8 },
  { key: "Neha Kapoor", id: "00000000-0000-4000-8000-00000000d0c8", specialization: "Dermatology", qualification: "MBBS, MD Dermatology (test data)", experienceYears: 7, fee: 700,
    days: [2, 4, 6], blocks: [["09:30", "13:30"]], slot: 20, perDay: 12 },
  { key: "Arjun Iyer", id: "00000000-0000-4000-8000-00000000d0ca", specialization: "Orthopaedics", qualification: "MBBS, MS Orthopaedics (test data)", experienceYears: 12, fee: 900,
    days: [1, 2, 3, 4, 5, 6], blocks: [["17:00", "20:00"]], slot: 20, perDay: 9 },
  { key: "Fatima Shaikh", id: "00000000-0000-4000-8000-00000000d0cc", specialization: "ENT", qualification: "MBBS, MS ENT (test data)", experienceYears: 9, fee: 650,
    days: [1, 2, 3, 4, 5], blocks: [["09:00", "12:00"]], slot: 15, perDay: 12 },
];

function refuse(message) {
  console.error(`dev-verify-demo: refused: ${message}`);
  process.exit(2);
}

// ---- Guards that need no network ------------------------------------------------------------
const withOwnership = process.argv.includes("--with-ownership-check");
const apiUrl = process.env.API_URL ?? "";
const email = process.env.DEMO_EMAIL ?? "";
const password = process.env.DEMO_PASSWORD ?? "";
const ownershipPassword = process.env.DEMO_OWNERSHIP_PASSWORD ?? "";
if (process.env.CI) refuse("CI is set");
if (apiUrl !== DEMO_API) refuse(`API_URL must be exactly ${DEMO_API}`);
if (email !== DEMO_EMAIL) refuse(`DEMO_EMAIL must be exactly ${DEMO_EMAIL}`);
if (!password) refuse("DEMO_PASSWORD is empty");
if (withOwnership && ownershipPassword.length < 8) refuse("--with-ownership-check needs DEMO_OWNERSHIP_PASSWORD (8+ characters)");

let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

async function call(method, path, body, token) {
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

const hhmm = (t) => String(t).slice(0, 5);
const minutes = (t) => Number(hhmm(t).slice(0, 2)) * 60 + Number(hhmm(t).slice(3, 5));
function clinicDate(offsetDays = 0) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}
const weekday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();

// ---- One sign-in --------------------------------------------------------------------------------
const signin = await call("POST", "/auth/signin", { email, password });
if (signin.status !== 200) refuse(`sign-in returned ${signin.status} (not retried)`);
if (signin.data?.user?.email !== DEMO_EMAIL || signin.data?.user?.role !== "patient") refuse("signed-in account is not the demo patient");
const token = signin.data.tokens.accessToken;
const get = (path) => call("GET", path, undefined, token);
const post = (path, body) => call("POST", path, body, token);

// ---- Guard before any write: the seeded dev database ---------------------------------------
const list = await get("/doctors?pageSize=100");
if (list.status !== 200) refuse(`GET /doctors returned ${list.status}`);
const listed = new Map(list.data.doctors.map((d) => [d.id, d]));
if (!EXPECTED.every((e) => listed.has(e.id))) refuse("the six demo doctors are not all listed; this is not the seeded dev database");

// ---- Doctor listing and details -------------------------------------------------------------------
for (const e of EXPECTED) {
  const l = listed.get(e.id);
  check(`listing: ${e.key} is ${e.specialization}`, l.specialization === e.specialization && l.isActive === true);
  const d = await get(`/doctors/${e.id}`);
  const doc = d.data?.doctor;
  check(
    `details: ${e.key} qualification, experience, fee`,
    d.status === 200 && doc.qualification === e.qualification && doc.experienceYears === e.experienceYears && Number(doc.consultationFee) === e.fee,
    d.status === 200 ? "" : `status ${d.status}`,
  );
}

// ---- Weekly schedules -------------------------------------------------------------------------------
for (const e of EXPECTED) {
  const s = await get(`/doctors/${e.id}/schedule`);
  const days = s.data?.days ?? [];
  const ok =
    s.status === 200 &&
    s.data.timezone === "Asia/Kolkata" &&
    JSON.stringify(days.map((d) => d.dayOfWeek)) === JSON.stringify(e.days) &&
    days.every(
      (d) =>
        JSON.stringify(d.blocks.map((b) => [hhmm(b.startTime), hhmm(b.endTime)])) === JSON.stringify(e.blocks) &&
        d.blocks.every((b) => b.slotDurationMinutes === e.slot),
    );
  check(`schedule: ${e.key} days, blocks, ${e.slot}-min slots, Asia/Kolkata`, ok);
}

// ---- Available slots on the next working day (from tomorrow, so the 15-minute cut-off never applies)
const mine = await get("/appointments/mine?pageSize=100");
const myActive = (mine.data?.appointments ?? []).filter((a) => a.status === "scheduled");
for (const e of EXPECTED) {
  let date = null;
  let slots = [];
  for (let offset = 1; offset <= 14 && !date; offset++) {
    const candidate = clinicDate(offset);
    if (!e.days.includes(weekday(candidate))) continue;
    const a = await get(`/doctors/${e.id}/availability?date=${candidate}`);
    if (a.status === 200 && a.data.slots.length > 0) {
      date = candidate;
      slots = a.data.slots;
    }
  }
  if (!date) {
    check(`slots: ${e.key} has a working day with free slots in the next 14 days`, false);
    continue;
  }
  const aligned = slots.every((s) => {
    const start = minutes(s.startTime);
    return (
      minutes(s.endTime) - start === e.slot &&
      e.blocks.some(([bs, be]) => start >= minutes(bs) && start + e.slot <= minutes(be) && (start - minutes(bs)) % e.slot === 0)
    );
  });
  const mineThatDay = myActive.filter((a) => a.doctor.id === e.id && a.date === date).length;
  check(`slots: ${e.key} on ${date} are ${e.slot}-min and inside the weekly hours`, aligned);
  check(
    `slots: ${e.key} on ${date} count ${slots.length} of ${e.perDay}`,
    slots.length <= e.perDay && slots.length >= e.perDay - mineThatDay,
    slots.length === e.perDay - mineThatDay ? "" : "other bookings may exist on this day",
  );
}

// ---- Unavailable dates ---------------------------------------------------------------------------
let sunday = 1;
while (weekday(clinicDate(sunday)) !== 0) sunday++;
for (const e of EXPECTED) {
  const a = await get(`/doctors/${e.id}/availability?date=${clinicDate(sunday)}`);
  check(`unavailable: ${e.key} has no slots on Sunday ${clinicDate(sunday)}`, a.status === 200 && a.data.slots.length === 0);
}
const fatima = EXPECTED.find((e) => e.key === "Fatima Shaikh");
const emptyWorkdays = [];
const fullWorkdays = new Set();
for (let offset = 1; offset <= 30; offset++) {
  const date = clinicDate(offset);
  if (!fatima.days.includes(weekday(date))) continue;
  const a = await get(`/doctors/${fatima.id}/availability?date=${date}`);
  if (a.status === 200 && a.data.slots.length === 0) emptyWorkdays.push(date);
  else if (a.status === 200) fullWorkdays.add(date);
}
const leaveOk =
  emptyWorkdays.length === 3 &&
  weekday(emptyWorkdays[0]) === 1 &&
  emptyWorkdays[1] === addDays(emptyWorkdays[0], 1) &&
  emptyWorkdays[2] === addDays(emptyWorkdays[0], 2) &&
  fullWorkdays.has(addDays(emptyWorkdays[0], 3));
check(
  "unavailable: Fatima Shaikh's leave is exactly Monday–Wednesday, with slots on the Thursday after",
  leaveOk,
  leaveOk ? emptyWorkdays.join(", ") : `empty working days found: ${emptyWorkdays.join(", ") || "none"} (re-seed if the leave has passed)`,
);
function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// ---- Booking, taken slot, reschedule, cancel (through the API) -----------------------------------
const tp = EXPECTED[0];
let slot = null;
for (let offset = 1; offset <= 14 && !slot; offset++) {
  const date = clinicDate(offset);
  const a = await get(`/doctors/${tp.id}/availability?date=${date}`);
  if (a.status === 200 && a.data.slots.length > 0) slot = { date, startTime: hhmm(a.data.slots[0].startTime) };
}
if (!slot) {
  check("booking: a free Test Physician slot exists", false);
} else {
  const booked = await post("/appointments", { doctorId: tp.id, ...slot, reason: "Verification booking (DEV)" });
  check("booking: a free slot returns 201", booked.status === 201, `status ${booked.status}`);
  const original = booked.data?.appointment;

  const again = await post("/appointments", { doctorId: tp.id, ...slot, reason: "Verification duplicate (DEV)" });
  check(
    "taken slot: the same slot returns 409 SLOT_NOT_AVAILABLE with alternatives",
    again.status === 409 && again.error?.code === "SLOT_NOT_AVAILABLE" && Array.isArray(again.error?.alternatives),
    `status ${again.status} ${again.error?.code ?? ""}`,
  );

  if (original) {
    const next = await get(`/doctors/${tp.id}/availability?date=${slot.date}`);
    const target = (next.data?.slots ?? []).find((s) => hhmm(s.startTime) !== slot.startTime);
    let current = original;
    if (target) {
      const moved = await post(`/appointments/${original.id}/reschedule`, { date: slot.date, startTime: hhmm(target.startTime) });
      const fresh = moved.data?.appointment;
      const old = await get(`/appointments/${original.id}`);
      check(
        "reschedule: returns a new visit and the old one becomes rescheduled",
        (moved.status === 200 || moved.status === 201) && fresh?.rescheduledFrom === original.id && old.data?.appointment?.status === "rescheduled",
        `status ${moved.status}`,
      );
      if (fresh) current = fresh;
    } else {
      check("reschedule: a second free slot exists that day", false);
    }

    const cancelled = await post(`/appointments/${current.id}/cancel`, {});
    check("cancel: the visit becomes cancelled", cancelled.status === 200 && cancelled.data?.appointment?.status === "cancelled", `status ${cancelled.status}`);
    const after = await get(`/appointments/${current.id}`);
    check("leftovers: the verification visit ends cancelled", after.data?.appointment?.status === "cancelled");
  }
}

// ---- Appointment history ------------------------------------------------------------------------
const history = await get("/appointments/mine?pageSize=100");
const all = history.data?.appointments ?? [];
const completed = all.filter((a) => PAST_VISITS.includes(a.id) && a.status === "completed");
check("history: both seeded completed visits are listed", history.status === 200 && completed.length === 2, `${completed.length} of 2`);
check("history: statuses include scheduled, rescheduled and cancelled", ["scheduled", "rescheduled", "cancelled"].every((s) => all.some((a) => a.status === s)));

// ---- Optional ownership check (one extra exact-email patient) ------------------------------------
if (withOwnership) {
  const target = all[0]?.id;
  let other = await call("POST", "/auth/signup", {
    fullName: "Ownership Check (DEV)",
    email: OWNERSHIP_EMAIL,
    password: ownershipPassword,
    confirmPassword: ownershipPassword,
    role: "patient",
  });
  if (other.status === 409) other = await call("POST", "/auth/signin", { email: OWNERSHIP_EMAIL, password: ownershipPassword });
  const otherToken = other.data?.tokens?.accessToken;
  if (!otherToken || !target) {
    check("ownership: second demo patient signed in", false, `status ${other.status}`);
  } else {
    const created = await call("POST", "/patients", { fullName: "Ownership Check (DEV)", phone: "+919000000002", dateOfBirth: "1990-01-01", gender: "other" }, otherToken);
    check("ownership: second demo patient has a patient record", created.status === 201 || created.status === 409, `status ${created.status}`);
    const peek = await call("GET", `/appointments/${target}`, undefined, otherToken);
    check("ownership: another patient cannot read the demo patient's visit", peek.status === 403 || peek.status === 404, `status ${peek.status}`);
  }
}

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
