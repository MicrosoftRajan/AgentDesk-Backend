import type { AppointmentStatus } from "../../src/models/enums";
import type {
  ListFilter,
  PrescriptionHistoryEntry,
  PrescriptionsRepository,
  PrescriptionsTx,
  VisitRow,
} from "../../src/modules/prescriptions/prescriptions.repository";
import type { Medicine, PrescriptionScope, PrescriptionView } from "../../src/modules/prescriptions/prescriptions.types";

export type VisitFake = {
  appointmentId: string;
  patientId: string;
  doctorProfileId: string;
  patientProfileId: string | null;
  doctorName: string;
  specialization: string;
  date: string;
  startTime: string;
  endTime: string;
  status: AppointmentStatus;
};

export type SavedFake = { id: string; savedAt: string; medicines: Medicine[] };

/* Where a save can be made to fail. "deadlock" throws a 40P01-coded error at commit. */
export type FailPoint = "upsert" | "items" | "history" | "commit" | "deadlock";

/* Lets other requests run between steps, as a real database round trip would. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/* In memory, keeping the database rules the API depends on:
- one prescription per visit (the unique appointment_id),
- all-or-nothing transactions (an undo log, so one rollback never touches another's commit),
- a row lock per visit, held until commit or rollback, so two saves of one visit run one after the other. */
export class FakePrescriptionsRepository implements PrescriptionsRepository {
  readonly visits = new Map<string, VisitFake>();
  readonly saved = new Map<string, SavedFake>();
  readonly history: PrescriptionHistoryEntry[] = [];
  readonly stats = { started: 0, committed: 0, rolledBack: 0 };
  readonly failures = new Map<FailPoint, number>();
  /* Every visit row lock taken, in order. */
  readonly locks: string[] = [];
  private readonly lockTails = new Map<string, Promise<void>>();
  private seq = 0;

  failNext(point: FailPoint, times = 1) {
    this.failures.set(point, times);
  }

  private maybeFail(point: FailPoint) {
    const left = this.failures.get(point) ?? 0;
    if (left <= 0) return;
    this.failures.set(point, left - 1);
    if (point === "deadlock") throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
    throw new Error(`${point} failed`);
  }

  private async hold(key: string): Promise<() => void> {
    const previous = this.lockTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    this.lockTails.set(key, previous.then(() => mine));
    await previous;
    return release;
  }

  private inScope(v: VisitFake, scope: PrescriptionScope) {
    return scope.kind === "doctor" ? v.doctorProfileId === scope.profileId : v.patientProfileId === scope.profileId;
  }

  private row(v: VisitFake): VisitRow {
    return { appointmentId: v.appointmentId, status: v.status, date: v.date, doctorProfileId: v.doctorProfileId, patientProfileId: v.patientProfileId };
  }

  private view(v: VisitFake): PrescriptionView | undefined {
    const s = this.saved.get(v.appointmentId);
    if (!s) return undefined;
    return {
      appointmentId: v.appointmentId,
      visit: { date: v.date, startTime: v.startTime, endTime: v.endTime, status: v.status },
      doctor: { fullName: v.doctorName, specialization: v.specialization },
      savedAt: s.savedAt,
      medicines: structuredClone(s.medicines),
    };
  }

  async findVisit(appointmentId: string, scope: PrescriptionScope) {
    const v = this.visits.get(appointmentId);
    return v && this.inScope(v, scope) ? this.row(v) : undefined;
  }

  async findView(appointmentId: string, scope: PrescriptionScope) {
    const v = this.visits.get(appointmentId);
    return v && this.inScope(v, scope) ? this.view(v) : undefined;
  }

  async list(filter: ListFilter) {
    const rows = [...this.visits.values()]
      .filter((v) => this.inScope(v, filter.scope) && (!filter.patientId || v.patientId === filter.patientId) && this.saved.has(v.appointmentId))
      .sort((a, b) => (`${a.date} ${a.startTime}` < `${b.date} ${b.startTime}` ? 1 : -1));
    return { rows: rows.slice(filter.offset, filter.offset + filter.limit).map((v) => this.view(v)!), total: rows.length };
  }

  async transaction<T>(fn: (tx: PrescriptionsTx) => Promise<T>): Promise<T> {
    this.stats.started += 1;
    const undo: Array<() => void> = [];
    const releases: Array<() => void> = [];
    try {
      const result = await fn(this.tx(undo, releases));
      await tick();
      this.maybeFail("deadlock");
      this.maybeFail("commit");
      this.stats.committed += 1;
      return result;
    } catch (error) {
      for (const step of undo.reverse()) step();
      this.stats.rolledBack += 1;
      throw error;
    } finally {
      for (const release of releases) release();
    }
  }

  private tx(undo: Array<() => void>, releases: Array<() => void>): PrescriptionsTx {
    return {
      lockVisitForDoctor: async (appointmentId, doctorProfileId) => {
        const v = this.visits.get(appointmentId);
        if (!v || v.doctorProfileId !== doctorProfileId) return undefined;
        releases.push(await this.hold(appointmentId));
        this.locks.push(appointmentId);
        return this.row(v);
      },
      findPrescription: async (appointmentId) => {
        await tick();
        const s = this.saved.get(appointmentId);
        return s ? structuredClone(s) : undefined;
      },
      upsertPrescription: async (appointmentId, existingId, savedAt) => {
        await tick();
        this.maybeFail("upsert");
        const current = this.saved.get(appointmentId);
        if (existingId) {
          const previous = current!.savedAt;
          current!.savedAt = savedAt.toISOString();
          undo.push(() => (current!.savedAt = previous));
          return existingId;
        }
        if (current) throw Object.assign(new Error("duplicate key"), { code: "23505" });
        this.seq += 1;
        const id = `7${String(this.seq).padStart(7, "0")}-0000-4000-8000-000000000000`;
        this.saved.set(appointmentId, { id, savedAt: savedAt.toISOString(), medicines: [] });
        undo.push(() => this.saved.delete(appointmentId));
        return id;
      },
      replaceItems: async (prescriptionId, medicines) => {
        this.maybeFail("items");
        const s = [...this.saved.values()].find((x) => x.id === prescriptionId)!;
        const previous = s.medicines;
        s.medicines = structuredClone(medicines);
        undo.push(() => (s.medicines = previous));
      },
      insertHistory: async (entry) => {
        this.maybeFail("history");
        const copy = structuredClone(entry);
        this.history.push(copy);
        undo.push(() => this.history.splice(this.history.indexOf(copy), 1));
      },
      view: async (appointmentId) => {
        const v = this.visits.get(appointmentId);
        return v ? this.view(v) : undefined;
      },
    };
  }
}
