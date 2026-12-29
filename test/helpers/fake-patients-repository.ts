import type { AppointmentStatus } from "../../src/models/enums";
import {
  CARE_STATUSES,
  DuplicatePatientError,
  pickDemographics,
  type AppointmentFilter,
  type CareScope,
  type DemographicPatch,
  type NewPatientInput,
  type PatientsRepository,
  type SearchFilter,
} from "../../src/modules/patients/patients.repository";
import type { PatientRecord } from "../../src/modules/patients/patients.types";

/* The stored row, including the columns the API must never return. */
export type PatientRow = Omit<PatientRecord, "hasLogin"> & { profileId: string | null };

export type AppointmentRow = {
  id: string;
  patientId: string;
  doctorId: string;
  doctorProfileId: string;
  doctorName: string;
  specialization: string;
  date: string;
  startTime: string;
  endTime: string;
  status: AppointmentStatus;
  reason: string | null;
  notes: string | null;
};

const toRecord = ({ profileId, ...row }: PatientRow): PatientRecord => ({ ...row, hasLogin: profileId !== null });

/* Mirrors the Drizzle repository's rules, including the care check, so the HTTP tests exercise
the same access decisions. */
export class FakePatientsRepository implements PatientsRepository {
  readonly patients = new Map<string, PatientRow>();
  readonly appointments: AppointmentRow[] = [];
  private seq = 0;
  private tick = 0;
  constructor(private readonly clock: () => Date) {}

  private nextId() {
    this.seq += 1;
    return `00000000-0000-4000-8000-${String(this.seq).padStart(12, "0")}`;
  }

  private stamp() {
    this.tick += 1;
    return new Date(this.clock().getTime() + this.tick);
  }

  add(row: Omit<PatientRow, "createdAt" | "updatedAt"> & Partial<Pick<PatientRow, "createdAt" | "updatedAt">>) {
    const now = this.stamp();
    this.patients.set(row.id, { createdAt: now, updatedAt: now, ...row });
  }

  private hasCare(id: string, care: CareScope) {
    return this.appointments.some(
      (a) =>
        a.patientId === id &&
        a.doctorProfileId === care.doctorProfileId &&
        (CARE_STATUSES as readonly string[]).includes(a.status) &&
        a.date >= care.since,
    );
  }

  private patch(row: PatientRow | undefined, values: Partial<PatientRow>) {
    if (!row) return undefined;
    if (Object.keys(values).length > 0) Object.assign(row, values, { updatedAt: this.stamp() });
    return toRecord(row);
  }

  async findById(id: string) {
    const row = this.patients.get(id);
    return row ? toRecord(row) : undefined;
  }

  async findByProfile(profileId: string) {
    const row = [...this.patients.values()].find((p) => p.profileId === profileId);
    return row ? toRecord(row) : undefined;
  }

  async findByIdForDoctor(id: string, care: CareScope) {
    return this.hasCare(id, care) ? this.findById(id) : undefined;
  }

  async create(input: NewPatientInput) {
    if (input.profileId && [...this.patients.values()].some((p) => p.profileId === input.profileId)) {
      throw new DuplicatePatientError();
    }
    const id = this.nextId();
    this.add({ id, ...(pickDemographics(input) as Required<DemographicPatch>), profileId: input.profileId, medicalNotes: null });
    return toRecord(this.patients.get(id)!);
  }

  async updateById(id: string, patch: DemographicPatch) {
    return this.patch(this.patients.get(id), pickDemographics(patch));
  }

  async updateByProfile(profileId: string, patch: DemographicPatch) {
    const row = [...this.patients.values()].find((p) => p.profileId === profileId);
    return this.patch(row, pickDemographics(patch));
  }

  async updateNotesForDoctor(id: string, care: CareScope, medicalNotes: string | null) {
    return this.hasCare(id, care) ? this.patch(this.patients.get(id), { medicalNotes }) : undefined;
  }

  async withHindiName(limit: number) {
    return [...this.patients.values()].filter((p) => /[\u0900-\u097F]/.test(p.fullName)).slice(0, limit);
  }

  async search(filter: SearchFilter) {
    const q = filter.q?.toLowerCase();
    const sign = filter.order === "desc" ? -1 : 1;
    const matching = [...this.patients.values()]
      .filter((p) => !q || p.fullName.toLowerCase().includes(q) || p.phone.startsWith(filter.q!))
      .sort((a, b) => {
        const [x, y] = filter.sort === "name" ? [a.fullName, b.fullName] : [a.createdAt.getTime(), b.createdAt.getTime()];
        if (x !== y) return (x < y ? -1 : 1) * sign;
        return a.id < b.id ? -1 : 1;
      });
    return {
      rows: matching
        .slice(filter.offset, filter.offset + filter.limit)
        .map(({ id, fullName, phone, dateOfBirth }) => ({ id, fullName, phone, dateOfBirth })),
      total: matching.length,
    };
  }

  async listAppointments(filter: AppointmentFilter) {
    const sign = filter.order === "asc" ? 1 : -1;
    const matching = this.appointments
      .filter(
        (a) =>
          a.patientId === filter.patientId &&
          (!filter.doctorProfileId || a.doctorProfileId === filter.doctorProfileId) &&
          (!filter.status || a.status === filter.status) &&
          (!filter.from || a.date >= filter.from) &&
          (!filter.to || a.date <= filter.to),
      )
      .sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime) * sign);
    return {
      rows: matching.slice(filter.offset, filter.offset + filter.limit).map((a) => ({
        id: a.id,
        date: a.date,
        startTime: a.startTime.slice(0, 5),
        endTime: a.endTime.slice(0, 5),
        status: a.status,
        reason: a.reason,
        doctor: { id: a.doctorId, fullName: a.doctorName, specialization: a.specialization },
      })),
      total: matching.length,
    };
  }
}
