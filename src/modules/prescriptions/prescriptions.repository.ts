import { and, asc, count, desc, eq, inArray, type SQL } from "drizzle-orm";
import type { Database } from "../../config/database";
import { actionHistory, appointments, doctors, patients, prescriptionItems, prescriptions, profiles } from "../../models";
import type { AppointmentStatus } from "../../models/enums";
import type { Medicine, PrescriptionScope, PrescriptionSnapshot, PrescriptionView } from "./prescriptions.types";

/* The visit a prescription belongs to, as the writer and the edit rule need it. The profile IDs only
route live events; they're never sent to the app. */
export type VisitRow = {
  appointmentId: string;
  status: AppointmentStatus;
  date: string;
  doctorProfileId: string;
  patientProfileId: string | null;
};

export type PrescriptionHistoryEntry = {
  performedBy: string;
  appointmentId: string;
  /* Null on the first save of a visit. */
  beforeState: PrescriptionSnapshot | null;
  afterState: PrescriptionSnapshot;
  description: string;
};

export type ListFilter = { scope: PrescriptionScope; patientId?: string; limit: number; offset: number };

/* Everything one save may do, inside one database transaction. */
export interface PrescriptionsTx {
  /* The doctor's own visit, locked (SELECT … FOR UPDATE OF appointments) until commit. The lock also
  serializes against status changes, which lock the same row. Undefined when it isn't theirs. */
  lockVisitForDoctor(appointmentId: string, doctorProfileId: string): Promise<VisitRow | undefined>;
  findPrescription(appointmentId: string): Promise<{ id: string; savedAt: string; medicines: Medicine[] } | undefined>;
  /* Creates the visit's prescription or stamps the existing one; returns its id. */
  upsertPrescription(appointmentId: string, existingId: string | undefined, savedAt: Date): Promise<string>;
  /* Deletes the old items and inserts the new list in order. */
  replaceItems(prescriptionId: string, medicines: Medicine[]): Promise<void>;
  insertHistory(entry: PrescriptionHistoryEntry): Promise<void>;
  /* The response, read inside the transaction so nothing after commit can fail the request. */
  view(appointmentId: string): Promise<PrescriptionView | undefined>;
}

export interface PrescriptionsRepository {
  /* The visit, limited to the caller's own visits in the SQL. */
  findVisit(appointmentId: string, scope: PrescriptionScope): Promise<VisitRow | undefined>;
  /* The visit's saved prescription, limited the same way. */
  findView(appointmentId: string, scope: PrescriptionScope): Promise<PrescriptionView | undefined>;
  /* Saved prescriptions on the caller's own visits, newest visit first. */
  list(filter: ListFilter): Promise<{ rows: PrescriptionView[]; total: number }>;
  /* Runs fn in one database transaction: every write commits together or none does. */
  transaction<T>(fn: (tx: PrescriptionsTx) => Promise<T>): Promise<T>;
}

type Db = Database["db"];
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Reader = Pick<Db, "select">;

const hhmm = (time: string) => time.slice(0, 5);

function scopeCondition(scope: PrescriptionScope): SQL {
  return scope.kind === "doctor" ? eq(doctors.profileId, scope.profileId) : eq(patients.profileId, scope.profileId);
}

const visitColumns = {
  appointmentId: appointments.id,
  status: appointments.status,
  date: appointments.appointmentDate,
  doctorProfileId: doctors.profileId,
  patientProfileId: patients.profileId,
};

const visitQuery = (db: Reader) =>
  db
    .select(visitColumns)
    .from(appointments)
    .innerJoin(doctors, eq(doctors.id, appointments.doctorId))
    .innerJoin(patients, eq(patients.id, appointments.patientId));

/* No medical notes, names of patients, reasons or contact details are selected. */
const headColumns = {
  prescriptionId: prescriptions.id,
  savedAt: prescriptions.savedAt,
  appointmentId: appointments.id,
  date: appointments.appointmentDate,
  startTime: appointments.startTime,
  endTime: appointments.endTime,
  status: appointments.status,
  doctorName: profiles.fullName,
  specialization: doctors.specialization,
};

type Head = {
  prescriptionId: string;
  savedAt: Date;
  appointmentId: string;
  date: string;
  startTime: string;
  endTime: string;
  status: AppointmentStatus;
  doctorName: string;
  specialization: string;
};

const headQuery = (db: Reader) =>
  db
    .select(headColumns)
    .from(prescriptions)
    .innerJoin(appointments, eq(appointments.id, prescriptions.appointmentId))
    .innerJoin(doctors, eq(doctors.id, appointments.doctorId))
    .innerJoin(profiles, eq(profiles.id, doctors.profileId))
    .innerJoin(patients, eq(patients.id, appointments.patientId));

const itemColumns = {
  prescriptionId: prescriptionItems.prescriptionId,
  medicine: prescriptionItems.medicine,
  dose: prescriptionItems.dose,
  frequency: prescriptionItems.frequency,
  duration: prescriptionItems.duration,
  instructions: prescriptionItems.instructions,
};

async function itemsFor(db: Reader, prescriptionIds: string[]): Promise<Map<string, Medicine[]>> {
  const byId = new Map<string, Medicine[]>(prescriptionIds.map((id) => [id, []]));
  if (prescriptionIds.length === 0) return byId;
  const rows = await db
    .select(itemColumns)
    .from(prescriptionItems)
    .where(inArray(prescriptionItems.prescriptionId, prescriptionIds))
    .orderBy(asc(prescriptionItems.prescriptionId), asc(prescriptionItems.position));
  for (const { prescriptionId, ...medicine } of rows) byId.get(prescriptionId)?.push(medicine);
  return byId;
}

async function withItems(db: Reader, heads: Head[]): Promise<PrescriptionView[]> {
  const items = await itemsFor(db, heads.map((h) => h.prescriptionId));
  return heads.map((h) => ({
    appointmentId: h.appointmentId,
    visit: { date: h.date, startTime: hhmm(h.startTime), endTime: hhmm(h.endTime), status: h.status },
    doctor: { fullName: h.doctorName, specialization: h.specialization },
    savedAt: h.savedAt.toISOString(),
    medicines: items.get(h.prescriptionId) ?? [],
  }));
}

function createTx(tx: Tx): PrescriptionsTx {
  return {
    async lockVisitForDoctor(appointmentId, doctorProfileId) {
      const [row] = await visitQuery(tx)
        .where(and(eq(appointments.id, appointmentId), eq(doctors.profileId, doctorProfileId)))
        .limit(1)
        .for("update", { of: appointments });
      return row;
    },

    async findPrescription(appointmentId) {
      const [head] = await tx
        .select({ id: prescriptions.id, savedAt: prescriptions.savedAt })
        .from(prescriptions)
        .where(eq(prescriptions.appointmentId, appointmentId))
        .limit(1);
      if (!head) return undefined;
      const items = await itemsFor(tx, [head.id]);
      return { id: head.id, savedAt: head.savedAt.toISOString(), medicines: items.get(head.id) ?? [] };
    },

    async upsertPrescription(appointmentId, existingId, savedAt) {
      if (existingId) {
        await tx.update(prescriptions).set({ savedAt, updatedAt: savedAt }).where(eq(prescriptions.id, existingId));
        return existingId;
      }
      const [created] = await tx.insert(prescriptions).values({ appointmentId, savedAt }).returning({ id: prescriptions.id });
      return created!.id;
    },

    async replaceItems(prescriptionId, medicines) {
      await tx.delete(prescriptionItems).where(eq(prescriptionItems.prescriptionId, prescriptionId));
      if (medicines.length === 0) return;
      await tx.insert(prescriptionItems).values(medicines.map((m, position) => ({ prescriptionId, position, ...m })));
    },

    async insertHistory(entry) {
      await tx.insert(actionHistory).values({
        actionType: "prescribe",
        performedBy: entry.performedBy,
        approvedBy: null,
        aiActionId: null,
        appointmentId: entry.appointmentId,
        beforeState: entry.beforeState,
        afterState: entry.afterState,
        description: entry.description,
      });
    },

    async view(appointmentId) {
      const heads = await headQuery(tx).where(eq(appointments.id, appointmentId)).limit(1);
      return (await withItems(tx, heads))[0];
    },
  };
}

export function createDrizzlePrescriptionsRepository(db: Db): PrescriptionsRepository {
  return {
    async findVisit(appointmentId, scope) {
      const [row] = await visitQuery(db)
        .where(and(eq(appointments.id, appointmentId), scopeCondition(scope)))
        .limit(1);
      return row;
    },

    async findView(appointmentId, scope) {
      const heads = await headQuery(db)
        .where(and(eq(appointments.id, appointmentId), scopeCondition(scope)))
        .limit(1);
      return (await withItems(db, heads))[0];
    },

    async list(filter) {
      const where = and(scopeCondition(filter.scope), filter.patientId ? eq(appointments.patientId, filter.patientId) : undefined);
      const [heads, totals] = await Promise.all([
        headQuery(db)
          .where(where)
          .orderBy(desc(appointments.appointmentDate), desc(appointments.startTime), asc(appointments.id))
          .limit(filter.limit)
          .offset(filter.offset),
        db
          .select({ total: count() })
          .from(prescriptions)
          .innerJoin(appointments, eq(appointments.id, prescriptions.appointmentId))
          .innerJoin(doctors, eq(doctors.id, appointments.doctorId))
          .innerJoin(patients, eq(patients.id, appointments.patientId))
          .where(where),
      ]);
      return { rows: await withItems(db, heads), total: totals[0]?.total ?? 0 };
    },

    transaction: (fn) => db.transaction((tx) => fn(createTx(tx))),
  };
}
