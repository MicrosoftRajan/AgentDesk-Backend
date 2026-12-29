/* Access rules for patient records (prompts/19):
   - patient: only their own record, found by the token's user ID; never medicalNotes.
   - receptionist: any record, demographics only; never medicalNotes.
   - admin: any record; reads medicalNotes, cannot change them.
   - doctor: only patients with a qualifying appointment (upcoming, or within the last 12 months,
     not cancelled/rescheduled); reads and changes medicalNotes only.
   A record the caller may not see is reported as 404, the same as a missing one. */
import { AppError } from "../../common/http";
import { logSecurityEvent } from "../../common/security-log";
import { pageInfo } from "../../common/schemas";
import type { UserRole } from "../../models/enums";
import { addYears, clinicNow } from "../../utils/clinic-time";
import { SUMMARY_VISIT_LIMIT } from "../ai/patient-summary";
import {
  DuplicatePatientError,
  pickDemographics,
  type CareScope,
  type PatientsRepository,
} from "./patients.repository";
import type { Caller, PatientRecord, PatientView } from "./patients.types";
import type {
  AppointmentsQuery,
  CreatePatientBody,
  SearchPatientsQuery,
  UpdateOwnPatientBody,
  UpdatePatientBody,
} from "./patients.validation";

export type PatientsServiceDeps = {
  repo: PatientsRepository;
  clock: () => Date;
  timeZone: string;
};

export const CARE_WINDOW_YEARS = 1;

const FRONT_DESK: readonly UserRole[] = ["admin", "receptionist"];
const READS_MEDICAL_NOTES: readonly UserRole[] = ["admin", "doctor"];

const patientNotFound = () => new AppError(404, "PATIENT_NOT_FOUND", "Patient not found");
const forbidden = () => new AppError(403, "AUTH_INSUFFICIENT_ROLE", "You do not have access to this");

/* Builds the response from an explicit field list, so new columns never leak by default. */
function toView(record: PatientRecord, role: UserRole): PatientView {
  const view: PatientView = {
    id: record.id,
    fullName: record.fullName,
    phone: record.phone,
    email: record.email,
    dateOfBirth: record.dateOfBirth,
    gender: record.gender,
    address: record.address,
    hasLogin: record.hasLogin,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
  if (READS_MEDICAL_NOTES.includes(role)) view.medicalNotes = record.medicalNotes;
  return view;
}

const paging = (q: { page: number; pageSize: number }) => ({ limit: q.pageSize, offset: (q.page - 1) * q.pageSize });

export function createPatientsService({ repo, clock, timeZone }: PatientsServiceDeps) {
  const careScope = (caller: Caller): CareScope => ({
    doctorProfileId: caller.userId,
    since: addYears(clinicNow(clock(), timeZone).date, -CARE_WINDOW_YEARS),
  });

  /* The one place that decides whether a caller may see a patient by ID. */
  async function visiblePatient(caller: Caller, id: string): Promise<PatientRecord> {
    let record: PatientRecord | undefined;
    if (caller.role === "doctor") record = await repo.findByIdForDoctor(id, careScope(caller));
    else if (FRONT_DESK.includes(caller.role)) record = await repo.findById(id);
    else throw forbidden(); // patients use /me; routes already block this, checked again here
    if (!record) throw patientNotFound();
    return record;
  }

  async function ownRecord(caller: Caller): Promise<PatientRecord> {
    if (caller.role !== "patient") throw forbidden();
    const record = await repo.findByProfile(caller.userId);
    if (!record) throw patientNotFound();
    return record;
  }

  return {
    /* A patient registers themselves (linked to their own login); the front desk registers walk-ins. */
    async create(caller: Caller, body: CreatePatientBody): Promise<PatientView> {
      let profileId: string | null;
      if (caller.role === "patient") profileId = caller.userId;
      else if (FRONT_DESK.includes(caller.role)) profileId = null;
      else throw forbidden();
      try {
        const record = await repo.create({
          fullName: body.fullName,
          phone: body.phone,
          dateOfBirth: body.dateOfBirth,
          gender: body.gender,
          email: body.email ?? null,
          address: body.address ?? null,
          profileId,
        });
        return toView(record, caller.role);
      } catch (error) {
        if (error instanceof DuplicatePatientError) {
          throw new AppError(409, "PATIENT_EXISTS", "A patient record already exists for this account");
        }
        throw error;
      }
    },

    async getOwn(caller: Caller): Promise<PatientView> {
      return toView(await ownRecord(caller), caller.role);
    },

    async updateOwn(caller: Caller, body: UpdateOwnPatientBody): Promise<PatientView> {
      if (caller.role !== "patient") throw forbidden();
      const record = await repo.updateByProfile(caller.userId, pickDemographics(body));
      if (!record) throw patientNotFound();
      return toView(record, caller.role);
    },

    async get(caller: Caller, id: string): Promise<PatientView> {
      return toView(await visiblePatient(caller, id), caller.role);
    },

    async update(caller: Caller, id: string, body: UpdatePatientBody): Promise<PatientView> {
      const { medicalNotes, ...demographics } = body;
      const touchesDemographics = Object.keys(demographics).length > 0;
      const touchesNotes = medicalNotes !== undefined;

      let record: PatientRecord | undefined;
      if (caller.role === "doctor") {
        if (touchesDemographics || !touchesNotes) throw forbidden();
        record = await repo.updateNotesForDoctor(id, careScope(caller), medicalNotes);
        if (record) logSecurityEvent({ event: "medical_notes_updated", userId: caller.userId, role: caller.role });
      } else if (FRONT_DESK.includes(caller.role)) {
        if (touchesNotes) throw forbidden();
        record = await repo.updateById(id, pickDemographics(demographics));
      } else {
        throw forbidden();
      }
      if (!record) throw patientNotFound();
      return toView(record, caller.role);
    },

    async search(query: SearchPatientsQuery) {
      const { rows, total } = await repo.search({ q: query.q, sort: query.sort, order: query.order, ...paging(query) });
      return { patients: rows, pagination: pageInfo(query, total) };
    },

    /* Not a route: only the staff assistant's name lookup, front desk only like search (plan 94). */
    async withHindiName(caller: Caller, limit: number) {
      if (caller.role !== "admin" && caller.role !== "receptionist") throw forbidden();
      return repo.withHindiName(limit);
    },

    async listOwnAppointments(caller: Caller, query: AppointmentsQuery) {
      const record = await ownRecord(caller);
      const { rows, total } = await repo.listAppointments({
        patientId: record.id,
        status: query.status,
        from: query.from,
        to: query.to,
        order: query.order,
        ...paging(query),
      });
      return { appointments: rows, pagination: pageInfo(query, total) };
    },

    /* Plan 39e: what the doctor's "Ask AI" summary may read. Doctor only; the same care rule as
    every other doctor route (visiblePatient), and only this doctor's own visits, newest 50. The
    caller (ai/doctor/record.ts) picks the few fields a model gets. `care` is the same rule, for the
    reads of other tables (plan 99). */
    async summarySource(caller: Caller, id: string) {
      if (caller.role !== "doctor") throw forbidden();
      const care = careScope(caller);
      const record = await visiblePatient(caller, id);
      const { rows } = await repo.listAppointments({
        patientId: record.id,
        doctorProfileId: caller.userId,
        order: "desc",
        limit: SUMMARY_VISIT_LIMIT,
        offset: 0,
      });
      return { record, visits: rows, today: clinicNow(clock(), timeZone).date, care };
    },

    /* A doctor sees only their own appointments with a patient they are related to. */
    async listAppointments(caller: Caller, id: string, query: AppointmentsQuery) {
      const record = await visiblePatient(caller, id);
      const { rows, total } = await repo.listAppointments({
        patientId: record.id,
        doctorProfileId: caller.role === "doctor" ? caller.userId : undefined,
        status: query.status,
        from: query.from,
        to: query.to,
        order: query.order,
        ...paging(query),
      });
      return { appointments: rows, pagination: pageInfo(query, total) };
    },
  };
}

export type PatientsService = ReturnType<typeof createPatientsService>;
