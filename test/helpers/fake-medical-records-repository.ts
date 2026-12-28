import type { CareScope } from "../../src/modules/patients/patients.repository";
import type { MedicalRecordsRepository, NewRecordInput } from "../../src/modules/medical-records/medical-records.repository";
import type { RecordStorage } from "../../src/modules/medical-records/medical-records.storage";
import { StorageError } from "../../src/modules/medical-records/medical-records.storage";
import type { RecordHistoryEntry, RecordRow } from "../../src/modules/medical-records/medical-records.types";

/* A doctor's qualifying visit with a patient (the care rule's input). */
export type CareFake = { doctorProfileId: string; patientId: string; date: string };

let n = 0;
const nextId = () => `9e000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;

/* In memory, keeping the rules the service depends on: owner checks in every lookup, status
transitions with their history row all-or-nothing, and the per-patient limit. */
export class FakeMedicalRecordsRepository implements MedicalRecordsRepository {
  readonly patients = new Map<string, string>(); // profileId → patientId
  readonly rows = new Map<string, RecordRow>();
  readonly history: RecordHistoryEntry[] = [];
  readonly care: CareFake[] = [];
  /* Make the next call of that method throw (a database failure). */
  fail = new Set<"markReady" | "markDeleting" | "remove" | "createPending">();
  clock: () => Date = () => new Date();

  private maybeFail(point: "markReady" | "markDeleting" | "remove" | "createPending") {
    if (this.fail.delete(point)) throw Object.assign(new Error("db down"), { code: "08006" });
  }

  async patientIdForProfile(profileId: string) {
    return this.patients.get(profileId);
  }

  async createPending(input: NewRecordInput, max: number) {
    this.maybeFail("createPending");
    const active = [...this.rows.values()].filter((r) => r.patientId === input.patientId && r.status !== "deleting").length;
    if (active >= max) return "limit" as const;
    const row: RecordRow = { ...input, id: nextId(), status: "pending", createdAt: this.clock() };
    this.rows.set(row.id, row);
    return { ...row };
  }

  async findOwned(id: string, patientId: string) {
    const row = this.rows.get(id);
    return row && row.patientId === patientId ? { ...row } : undefined;
  }

  private async transition(id: string, patientId: string, from: RecordRow["status"], to: RecordRow["status"], history: (r: RecordRow) => RecordHistoryEntry) {
    const row = this.rows.get(id);
    if (!row || row.patientId !== patientId || row.status !== from) return undefined;
    const next = { ...row, status: to };
    const entry = history(next); // built before anything changes, so a throw changes nothing
    this.rows.set(id, next);
    this.history.push(entry);
    return { ...next };
  }

  async markReady(id: string, patientId: string, history: (r: RecordRow) => RecordHistoryEntry) {
    this.maybeFail("markReady");
    return this.transition(id, patientId, "pending", "ready", history);
  }

  async markDeleting(id: string, patientId: string, history: (r: RecordRow) => RecordHistoryEntry) {
    this.maybeFail("markDeleting");
    return this.transition(id, patientId, "ready", "deleting", history);
  }

  async remove(id: string) {
    this.maybeFail("remove");
    if (this.rows.get(id)?.status !== "ready") this.rows.delete(id);
  }

  async claimForSweep(id: string) {
    const row = this.rows.get(id);
    if (!row || row.status === "ready") return false;
    this.rows.set(id, { ...row, status: "deleting" });
    return true;
  }

  async listReady(patientId: string, limit: number, offset: number) {
    const all = [...this.rows.values()]
      .filter((r) => r.patientId === patientId && r.status === "ready")
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));
    return { rows: all.slice(offset, offset + limit).map((r) => ({ ...r })), total: all.length };
  }

  private cares(patientId: string, care: CareScope) {
    return this.care.some((c) => c.patientId === patientId && c.doctorProfileId === care.doctorProfileId && c.date >= care.since);
  }

  async listReadyForDoctor(patientId: string, care: CareScope, limit: number) {
    return this.cares(patientId, care) ? this.listReady(patientId, limit, 0) : { rows: [], total: 0 };
  }

  async doctorCares(patientId: string, care: CareScope) {
    return this.cares(patientId, care);
  }

  async findReadyForDoctor(id: string, care: CareScope) {
    const row = this.rows.get(id);
    return row && row.status === "ready" && this.cares(row.patientId, care) ? { ...row } : undefined;
  }

  async stale(before: Date, limit: number) {
    return [...this.rows.values()].filter((r) => r.status !== "ready" && r.createdAt < before).slice(0, limit).map((r) => ({ ...r }));
  }
}

/* The bucket, in memory. `fail` makes the next call of that method fail like Supabase would. */
export class FakeStorage implements RecordStorage {
  readonly objects = new Map<string, { bytes: Buffer; contentType: string }>();
  fail = new Set<"put" | "remove" | "signedUrl">();

  async put(key: string, bytes: Buffer, contentType: string) {
    if (this.fail.delete("put")) throw new StorageError(500);
    if (this.objects.has(key)) throw new StorageError(409);
    this.objects.set(key, { bytes, contentType });
  }

  async remove(key: string) {
    if (this.fail.delete("remove")) throw new StorageError(500);
    this.objects.delete(key);
  }

  async signedUrl(key: string, seconds: number) {
    if (this.fail.delete("signedUrl")) throw new StorageError(500);
    if (!this.objects.has(key)) throw new StorageError(404);
    return `https://storage.test/sign/${encodeURIComponent(key)}?expires=${seconds}`;
  }
}
