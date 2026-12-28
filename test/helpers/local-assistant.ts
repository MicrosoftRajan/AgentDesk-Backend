/* Plan 93: the staff assistant with the local model's path, approval cards and the real appointment writer,
over HTTP and over made-up records in memory. Used by the tests (scripted replies) and by
scripts/llm-e2e.ts (the real local model). Nothing here can reach a database.
Plan 98: with `patients`, the patient assistant instead. Kavya (two visits) and Rohan (one) are signed in, each
with a reader that only returns their own records, and Confirm goes through the real appointment service. */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { errorHandler, notFoundHandler } from "../../src/common/error-handler";
import { createAuthMiddleware } from "../../src/middleware/authenticate";
import { createProtection } from "../../src/middleware/protect";
import type { UserRole } from "../../src/models/enums";
import { createActionsRouter } from "../../src/modules/ai/actions.routes";
import { createActionsService } from "../../src/modules/ai/actions.service";
import { draftTokenKey } from "../../src/modules/ai/assistant.draft-token";
import { createAssistantRouter } from "../../src/modules/ai/assistant.routes";
import { createAssistantService } from "../../src/modules/ai/assistant.service";
import type { RawExtraction } from "../../src/modules/ai/extraction/extraction.schema";
import { createAppointmentsService } from "../../src/modules/appointments/appointments.service";
import { AppError } from "../../src/common/http";
import type { PatientExtraction, StaffExtraction } from "../../src/services/llm/select";
import type { LlmProvider } from "../../src/services/llm/provider";
import { signAccessToken } from "../../src/utils/jwt";
import { FakeAppointmentsRepository } from "./fake-appointments-repository";
import { FakeClinicReader, TOMORROW } from "./fake-clinic-reader";
import { FakeLlmProvider, type Step } from "./fake-llm-provider";
import { createMemoryActionsRepository } from "./memory-actions";
import { createMemoryConversationsRepository } from "./memory-conversations";

const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
const KEY = draftTokenKey(SECRET);
/* Thursday 2026-11-26, 10:50 in Asia/Kolkata: the day of every evaluation sentence. */
export const NOW = new Date("2026-11-26T05:20:00.000Z");
const TZ = "Asia/Kolkata";

export const USERS = {
  reception: { id: "e0000000-0000-4000-8000-00000000000e", role: "receptionist" },
  admin: { id: "f0000000-0000-4000-8000-00000000000f", role: "admin" },
  admin2: { id: "f0000000-0000-4000-8000-0000000000f2", role: "admin" },
  doctor: { id: "d0000000-0000-4000-8000-0000000000d1", role: "doctor" },
  patient: { id: "a0000000-0000-4000-8000-00000000000a", role: "patient" },
  patient2: { id: "b0000000-0000-4000-8000-00000000000b", role: "patient" },
} as const satisfies Record<string, { id: string; role: UserRole }>;
export type Who = keyof typeof USERS;

export const NOTHING: RawExtraction = { intent: "UNCLEAR", language: "en", patientName: null, doctorName: null, specialization: null, originalDate: null, originalTime: null, newDate: null, newTime: null };
/* A model reply in the extraction's shape. */
export const says = (fields: Partial<RawExtraction>): Step => ({ kind: "json", value: { ...NOTHING, ...fields } });

export type Person = { id: string; name: string };
export type Doctor = Person & { kind: string; active?: boolean };
export type Visit = { id: string; patient: string; doctor: string; date: string; time: string };
export const uuid = (n: number) => `9${String(n).padStart(7, "0")}-0000-4000-8000-000000000000`;

/* Everybody is made up. Two Arjuns, a Geeta and a Gita, and visits that differ in doctor, day and time. */
export const CLINIC: { patients: Person[]; doctors: Doctor[]; visits: Visit[] } = {
  patients: ["Rohan Malhotra", "Arjun Nair", "Arjun Pillai", "Geeta Joshi", "Gita Kapoor", "Kavya Menon", "Ramesh Gupta"].map((name, i) => ({ id: uuid(i + 1), name })),
  doctors: [
    { id: uuid(21), name: "Anita Rao", kind: "Cardiology" },
    { id: uuid(22), name: "Bharat Kumar", kind: "Dermatology" },
    { id: uuid(23), name: "Vivek Sharma", kind: "Orthopaedics" },
    { id: uuid(24), name: "Neeta Sharma", kind: "Paediatrics" },
    { id: uuid(25), name: "Chitra Sen", kind: "ENT", active: false },
  ],
  visits: [
    { id: uuid(41), patient: uuid(1), doctor: uuid(21), date: "2026-11-27", time: "10:00" }, // Rohan, Rao, Friday
    { id: uuid(42), patient: uuid(2), doctor: uuid(22), date: "2026-11-30", time: "11:00" }, // Arjun Nair, Kumar, Monday
    { id: uuid(43), patient: uuid(3), doctor: uuid(21), date: "2026-11-27", time: "12:00" }, // Arjun Pillai, Rao, Friday
    { id: uuid(44), patient: uuid(6), doctor: uuid(21), date: "2026-11-27", time: "15:00" }, // Kavya, two visits
    { id: uuid(45), patient: uuid(6), doctor: uuid(22), date: "2026-11-30", time: "16:00" },
  ],
};

/* Who the signed-in patients are. */
export const PATIENT_RECORD = { patient: uuid(6), patient2: uuid(1) } as const; // Kavya Menon, Rohan Malhotra
export type PatientWho = keyof typeof PATIENT_RECORD;

const later = (time: string) => {
  const [h, m] = time.split(":").map(Number) as [number, number];
  return `${String(Math.floor((h * 60 + m + 30) / 60)).padStart(2, "0")}:${String((m + 30) % 60).padStart(2, "0")}`;
};

/* Reads the same visits the writer changes, so an approved change shows up in the next question. */
class Reader extends FakeClinicReader {
  constructor(private readonly repo: FakeAppointmentsRepository, clinic: typeof CLINIC) {
    super();
    this.patientRows = clinic.patients.map((p) => ({ id: p.id, fullName: p.name, dateOfBirth: null }));
    this.doctorRows = clinic.doctors.map((d) => ({ id: d.id, fullName: d.name, specialization: d.kind, isActive: d.active !== false }));
    this.refresh();
  }
  refresh() {
    const name = (rows: { id: string; fullName: string }[], id: string) => rows.find((r) => r.id === id)?.fullName ?? "";
    this.appointmentRows = this.repo.appointments.map((a) => ({
      id: a.appointmentId, date: a.date, startTime: a.startTime.slice(0, 5), status: a.status, doctorId: a.doctorId, doctorName: name(this.doctorRows, a.doctorId),
      patientId: a.patientId, patientName: a.patientId ? name(this.patientRows, a.patientId) : null, rescheduledFrom: a.rescheduledFrom ?? null,
    }));
  }
  override async listAppointments(filter: { patientId?: string; date?: string; upcomingOnly?: boolean }) {
    this.refresh();
    return super.listAppointments(filter);
  }
  override async appointments(ids: string[]) {
    this.refresh();
    return super.appointments(ids);
  }
  override async freeSlots(doctorId: string, date: string) {
    this.refresh();
    const taken = this.appointmentRows.filter((a) => a.doctorId === doctorId && a.date === date && a.status === "scheduled").map((a) => a.startTime);
    const free = await super.freeSlots(doctorId, date);
    return free.filter((t) => !taken.includes(t));
  }
}

/* What the real reader returns for a patient: nobody else's records, and no search. Any attempt is counted. */
class OwnReader extends Reader {
  constructor(repo: FakeAppointmentsRepository, clinic: typeof CLINIC, private readonly me: string) {
    super(repo, clinic);
    this.own = clinic.patients.find((p) => p.id === me)?.name ?? null;
  }
  override refresh() {
    super.refresh();
    this.appointmentRows = this.appointmentRows.filter((a) => a.patientId === this.me);
  }
  override async searchPatients(): Promise<never> {
    this.calls.push("searchPatients");
    throw new AppError(403, "AUTH_INSUFFICIENT_ROLE", "no");
  }
}

export type HarnessOptions = { patients?: { confirm: boolean }; steps?: Step[]; model?: LlmProvider; breaker?: StaffExtraction["breaker"]; draftsCanBeSent?: boolean; clinic?: typeof CLINIC; provider?: "cohere"; cohereSteps?: Step[]; cohereModel?: LlmProvider; patientSurface?: boolean };

export async function startLocalAssistant(options: HarnessOptions = {}) {
  const clinic = options.clinic ?? CLINIC;
  const conversations = createMemoryConversationsRepository();
  const appointments = new FakeAppointmentsRepository();
  const loginOf = (id: string) => (options.patients ? ((Object.keys(PATIENT_RECORD) as PatientWho[]).find((w) => PATIENT_RECORD[w] === id) ?? null) : null);
  for (const d of clinic.doctors) {
    appointments.doctors.set(d.id, { id: d.id, profileId: null as never, fullName: d.name, specialization: d.kind, isActive: d.active !== false });
    for (let day = 1; day <= 6; day++) appointments.schedules.push({ doctorId: d.id, dayOfWeek: day, startTime: "09:00:00", endTime: "19:00:00", slotDurationMinutes: 30 });
  }
  for (const p of clinic.patients) appointments.patients.set(p.id, { id: p.id, profileId: loginOf(p.id) ? USERS[loginOf(p.id)!].id : null, fullName: p.name, phone: "+910000000000" });
  for (const v of clinic.visits) {
    appointments.appointments.push({ appointmentId: v.id, patientId: v.patient, doctorId: v.doctor, date: v.date, startTime: v.time, endTime: later(v.time), status: "scheduled", rescheduledFrom: null, reason: null, bookedBy: USERS.reception.id });
  }
  appointments.admins.push(USERS.admin.id, USERS.admin2.id);
  const profiles = new Map<string, { name: string; role: UserRole }>([
    [USERS.reception.id, { name: "Desk One", role: "receptionist" }],
    [USERS.admin.id, { name: "Admin One", role: "admin" }],
    [USERS.admin2.id, { name: "Admin Two", role: "admin" }],
  ]);
  const actions = createMemoryActionsRepository({ appointments, conversations, profiles });
  const reader = new Reader(appointments, clinic);
  /* A whole day, 09:00 to 18:30: more than the assistant shows at once. */
  const wholeDay = Array.from({ length: 20 }, (_, i) => `${String(9 + Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`);
  reader.defaultFree = wholeDay;
  const own = Object.fromEntries((Object.keys(PATIENT_RECORD) as PatientWho[]).map((w) => [USERS[w].id, Object.assign(new OwnReader(appointments, clinic, PATIENT_RECORD[w]), { defaultFree: wholeDay })])) as Record<string, OwnReader>;
  const readerFor = (caller: { userId: string; role: UserRole }) => (caller.role === "patient" ? own[caller.userId]! : reader);

  const model = new FakeLlmProvider(options.steps ?? []);
  const cohere = new FakeLlmProvider(options.cohereSteps ?? []);
  const logs: string[] = [];
  const clock = () => NOW;
  /* Read on every request, so a test can switch the server back to Cohere. */
  const local: StaffExtraction = { provider: options.model ?? model, breaker: options.breaker ?? { state: "closed" }, maxTokens: 400, temperature: 0, draftsCanBeSent: options.draftsCanBeSent ?? false };
  const staff: { current: StaffExtraction | undefined } = { current: options.provider === "cohere" || options.patients ? undefined : local };
  const forPatients: PatientExtraction = { ...local, draftsCanBeConfirmed: options.patients?.confirm ?? false };
  const patients: { current: PatientExtraction | undefined } = { current: options.provider === "cohere" || !options.patients ? undefined : forPatients };
  const build = () =>
    createAssistantService({
      conversations: conversations.repo, provider: options.cohereModel ?? cohere, breaker: { state: "closed" }, staffExtraction: staff.current, patientExtraction: patients.current, schemaReady: () => true, patientSurface: () => options.patientSurface === true || options.patients !== undefined,
      readerFor, draftKey: KEY, clock, timeZone: TZ, limit: { max: 100_000, windowMs: 1 }, log: (line) => logs.push(line),
    });
  let service = build();
  const cards = createActionsService({ actions: actions.repo, conversations: conversations.repo, appointmentsRepo: appointments, readerFor, draftKey: KEY, clock, timeZone: TZ, schemaReady: () => true, limit: { max: 1000, windowMs: 1 } });

  /* What the app's Confirm button calls. */
  const visits = createAppointmentsService({ repo: appointments, clock, timeZone: TZ });

  const app = express();
  app.use(express.json());
  const protection = createProtection(createAuthMiddleware(SECRET, clock));
  app.use("/api/v1/ai/actions", createActionsRouter({ service: cards, protection }));
  app.use("/api/v1/ai", (req, res, next) => createAssistantRouter({ service, protection })(req, res, next));
  app.use(notFoundHandler);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/ai`;
  const tokens = Object.fromEntries(await Promise.all(Object.entries(USERS).map(async ([k, u]) => [k, await signAccessToken({ userId: u.id, role: u.role }, SECRET, 900, NOW)]))) as Record<Who, string>;

  type Json = Record<string, any>;
  async function call(who: Who, method: string, path: string, body?: unknown) {
    const response = await fetch(base + path, { method, headers: { Authorization: `Bearer ${tokens[who]}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, json: (text ? JSON.parse(text) : {}) as Json, text };
  }

  /* One conversation: say something or tap a choice, and get the reply. */
  async function talk(who: Who = "reception") {
    const c = await call(who, "POST", "/conversations", { surface: USERS[who].role === "patient" ? "patient" : "staff" });
    if (c.status !== 201) throw new Error(`conversation: ${c.status}`);
    const id = c.json.data.id as string;
    let version = c.json.data.version as number;
    const send = async (body: Json) => {
      const r = await call(who, "POST", `/conversations/${id}/messages`, { clientMessageId: randomUUID(), version, ...body });
      if (r.status !== 200) throw new Error(`message: ${r.status} ${r.json.error?.code ?? ""}`);
      version = r.json.data.version;
      return r.json.data.reply as Json;
    };
    return {
      id,
      version: () => version,
      say: (text: string) => send({ text }),
      tap: (reply: Json, label: string | RegExp) => {
        const choice = (reply.choices as { handle: string; label: string }[] | undefined)?.find((x) => (typeof label === "string" ? x.label.includes(label) : label.test(x.label)));
        if (!choice) throw new Error("no such choice");
        return send({ choice: { handle: choice.handle } });
      },
    };
  }

  const snapshot = () => JSON.stringify(appointments.appointments);
  return {
    model, cohere, reader, own, visits, appointments, actions, conversations, logs, call, talk, snapshot, untouched: snapshot(),
    switchToCohere: () => {
      staff.current = undefined;
      patients.current = undefined;
      service = build();
    },
    switchToLocal: () => {
      if (options.patients) patients.current = forPatients;
      else staff.current = local;
      service = build();
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
export { TOMORROW };
