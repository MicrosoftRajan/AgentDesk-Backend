/* Plan 55b. Read-side fakes built over the same in-memory data as FakeAppointmentsRepository, so a
change request, its hold and the appointment rows are always seen consistently:
- fakeChangeRequestReads: the list, the detail and eligible replacements;
- fakeDoctorsView: the doctors repository the availability routes and the options route read. Its
  booked times include held proposals, exactly like the Drizzle listBooked / listBookedInRange. */
import type { ChangeRequestsRepository } from "../../src/modules/change-requests/change-requests.repository";
import type { DoctorsRepository } from "../../src/modules/doctors/doctors.repository";
import type { DoctorView } from "../../src/modules/doctors/doctors.types";
import type { FakeAppointmentsRepository } from "./fake-appointments-repository";

const OPEN = ["pending", "under_review", "awaiting_patient_confirmation"];

export function fakeChangeRequestReads(repo: FakeAppointmentsRepository): ChangeRequestsRepository {
  return {
    async list(filter) {
      const rows = repo.changeRequests
        .filter((r) => !filter.doctorProfileId || repo.doctors.get(r.doctorId)?.profileId === filter.doctorProfileId)
        .filter((r) => !filter.status || r.status === filter.status)
        .filter((r) => filter.emergency === undefined || r.isEmergency === filter.emergency)
        .sort((a, b) => {
          const urgent = (r: typeof a) => (r.isEmergency && OPEN.includes(r.status) ? 1 : 0);
          return urgent(b) - urgent(a) || b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? -1 : 1);
        });
      return {
        rows: rows.slice(filter.offset, filter.offset + filter.limit).map((r) => {
          const a = repo.appointments.find((x) => x.appointmentId === r.appointmentId)!;
          return {
            id: r.id,
            status: r.status,
            kind: r.kind,
            isEmergency: r.isEmergency,
            createdAt: r.createdAt.toISOString(),
            appointment: { id: a.appointmentId, date: a.date, startTime: a.startTime },
            doctor: { id: r.doctorId, fullName: repo.doctors.get(r.doctorId)!.fullName },
            patientName: repo.patients.get(a.patientId)!.fullName,
            proposal: r.proposal ? { doctorId: r.proposal.doctorId, date: r.proposal.date, startTime: r.proposal.startTime, proposedAt: r.proposal.proposedAt } : null,
          };
        }),
        total: rows.length,
      };
    },

    async findDetail(id) {
      const r = repo.changeRequests.find((x) => x.id === id);
      if (!r) return undefined;
      const a = repo.appointments.find((x) => x.appointmentId === r.appointmentId)!;
      const doctor = repo.doctors.get(r.doctorId)!;
      const patient = repo.patients.get(a.patientId)!;
      const proposed = r.proposal ? repo.doctors.get(r.proposal.doctorId) : undefined;
      return {
        request: structuredClone(r),
        appointment: { id: a.appointmentId, date: a.date, startTime: a.startTime, endTime: a.endTime, status: a.status },
        doctor: { id: doctor.id, fullName: doctor.fullName, specialization: doctor.specialization, profileId: doctor.profileId },
        patient: { id: patient.id, fullName: patient.fullName, dateOfBirth: patient.dateOfBirth ?? "1990-06-15", profileId: patient.profileId },
        proposedDoctor: proposed ? { id: proposed.id, fullName: proposed.fullName, specialization: proposed.specialization } : null,
        events: repo.events
          .filter((e) => e.changeRequestId === id)
          .map((e) => ({ actorRole: e.actorRole, fromStatus: e.fromStatus, toStatus: e.toStatus, note: e.note, details: e.details, createdAt: new Date().toISOString() })),
      };
    },

    async listEligibleDoctors(specialization) {
      return [...repo.doctors.values()]
        .filter((d) => d.isActive && d.specialization.trim().toLowerCase() === specialization.trim().toLowerCase())
        .sort((a, b) => a.fullName.localeCompare(b.fullName))
        .map((d) => ({ id: d.id, fullName: d.fullName, specialization: d.specialization }));
    },
  };
}

export function fakeDoctorsView(repo: FakeAppointmentsRepository): DoctorsRepository {
  const view = (id: string): DoctorView | undefined => {
    const d = repo.doctors.get(id);
    return d
      ? { id: d.id, fullName: d.fullName, specialization: d.specialization, qualification: "MBBS", experienceYears: 5, consultationFee: 500, isActive: d.isActive, avatarUrl: null }
      : undefined;
  };
  return {
    async listDoctors() {
      const rows = [...repo.doctors.keys()].map((id) => view(id)!).filter((d) => d.isActive);
      return { rows, total: rows.length };
    },
    findDoctor: async (id) => view(id),
    findDoctorByProfile: async (profileId) => {
      const d = [...repo.doctors.values()].find((x) => x.profileId === profileId);
      return d ? view(d.id) : undefined;
    },
    listSchedules: async (doctorId, dayOfWeek) =>
      repo.schedules.filter((s) => s.doctorId === doctorId && (dayOfWeek === undefined || s.dayOfWeek === dayOfWeek)).map(({ doctorId: _d, ...s }) => s),
    isOnDayOff: async (doctorId, date) => repo.daysOff.some((d) => d.doctorId === doctorId && d.startDate <= date && date <= d.endDate),
    listBooked: async (doctorId, date, options) => repo.booked(doctorId, date, options),
    listDaysOffInRange: async (doctorId, from, to) =>
      repo.daysOff.filter((d) => d.doctorId === doctorId && d.startDate <= to && d.endDate >= from).map(({ startDate, endDate }) => ({ startDate, endDate })),
    listBookedInRange: async (doctorId, from, to) => {
      const dates = new Set<string>();
      for (const a of repo.appointments) if (a.doctorId === doctorId && a.date >= from && a.date <= to) dates.add(a.date);
      for (const r of repo.changeRequests) if (r.proposal?.doctorId === doctorId && r.proposal.date >= from && r.proposal.date <= to) dates.add(r.proposal.date);
      return [...dates].flatMap((date) => repo.booked(doctorId, date).map((b) => ({ date, ...b })));
    },
    updateDoctor: async () => undefined,
  };
}
