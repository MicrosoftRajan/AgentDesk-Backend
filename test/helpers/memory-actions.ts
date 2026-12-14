/* Plan 70d-2: an in-memory ActionsRepository with the database's rules: the unique draft token hash,
the conversation released in the same step as the insert, conditional reject and expiry, and names
joined at read time. Cards live in the fake appointments repository's aiCards map, so an approval
(AppointmentsTx.decideAiAction inside the writer's transaction) flips the same card this reads. */
import { randomUUID } from "node:crypto";
import type { UserRole } from "../../src/models/enums";
import type { ActionsRepository, CardPayload, CardRow, CardStatus, NewCard } from "../../src/modules/ai/actions.repository";
import type { FakeAppointmentsRepository } from "./fake-appointments-repository";
import type { createMemoryConversationsRepository } from "./memory-conversations";

type Stored = NewCard & { id: string; status: CardStatus; decidedBy: string | null; decidedAt: Date | null; decisionNote: string | null; userInput: null; createdAt: Date; updatedAt: Date };

export function createMemoryActionsRepository(deps: {
  appointments: FakeAppointmentsRepository;
  conversations: ReturnType<typeof createMemoryConversationsRepository>;
  profiles: Map<string, { name: string; role: UserRole }>;
}) {
  const cards = new Map<string, Stored>();
  const notifications: Array<{ userId: string; type: string; title: string; message: string; relatedAiActionId: string; relatedAppointmentId: string | null }> = [];
  deps.appointments.aiCards = cards as unknown as FakeAppointmentsRepository["aiCards"];

  const row = (c: Stored): CardRow => {
    const requester = deps.profiles.get(c.requestedBy);
    const doctor = deps.appointments.doctors.get(c.doctorId);
    const patient = deps.appointments.patients.get(c.patientId);
    const appointment = c.appointmentId ? deps.appointments.appointments.find((a) => a.appointmentId === c.appointmentId) : undefined;
    return {
      id: c.id,
      action: c.action,
      status: c.status,
      payload: structuredClone(c.payload) as CardPayload,
      requestedBy: c.requestedBy,
      requesterRole: requester?.role ?? "receptionist",
      requesterName: requester?.name ?? "",
      doctorId: c.doctorId,
      doctorName: doctor?.fullName ?? null,
      specialization: doctor?.specialization ?? null,
      patientId: c.patientId,
      patientName: patient?.fullName ?? null,
      appointmentId: c.appointmentId,
      appointmentDate: appointment?.date ?? null,
      appointmentStartTime: appointment?.startTime ?? null,
      decidedBy: c.decidedBy,
      deciderName: c.decidedBy ? (deps.profiles.get(c.decidedBy)?.name ?? null) : null,
      decidedAt: c.decidedAt,
      decisionNote: c.decisionNote,
      expiresAt: c.expiresAt,
      createdAt: c.createdAt,
    };
  };

  const effective = (c: Stored, now: Date): CardStatus => (c.status === "pending" && c.expiresAt.getTime() <= now.getTime() ? "expired" : c.status);

  const repo: ActionsRepository = {
    async create({ card, release, notice, now }) {
      if ([...cards.values()].some((c) => c.draftTokenHash === card.draftTokenHash)) return { status: "draft_invalid" };
      if (!deps.conversations.releaseDraft(release.conversationId, release.profileId, release.version, now)) return { status: "draft_invalid" };
      const id = randomUUID();
      cards.set(id, { ...structuredClone(card), id, status: "pending", decidedBy: null, decidedAt: null, decisionNote: null, userInput: null, createdAt: now, updatedAt: now });
      const admins = [...deps.profiles.entries()].filter(([pid, p]) => p.role === "admin" && pid !== card.requestedBy).map(([pid]) => pid).sort();
      for (const userId of admins) notifications.push({ userId, type: "action_pending", ...notice, relatedAiActionId: id, relatedAppointmentId: card.appointmentId });
      return { status: "created", id, notified: admins };
    },
    async get(id) {
      const c = cards.get(id);
      return c ? row(c) : undefined;
    },
    async list({ requestedBy, status, now, limit, offset }) {
      const all = [...cards.values()]
        .filter((c) => (!requestedBy || c.requestedBy === requestedBy) && (!status || effective(c, now) === status))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1));
      return { rows: all.slice(offset, offset + limit).map(row), total: all.length };
    },
    async counts({ requestedBy, now }) {
      const counts = { pending: 0, approved: 0, rejected: 0, expired: 0 };
      for (const c of cards.values()) if (!requestedBy || c.requestedBy === requestedBy) counts[effective(c, now)] += 1;
      return counts;
    },
    async reject(id, decidedBy, note, now) {
      const c = cards.get(id);
      if (!c || c.status !== "pending" || c.expiresAt.getTime() <= now.getTime()) return false;
      Object.assign(c, { status: "rejected", decidedBy, decidedAt: now, decisionNote: note, updatedAt: now });
      return true;
    },
    async expireDue(now, limit) {
      const due = [...cards.values()]
        .filter((c) => c.status === "pending" && c.expiresAt.getTime() <= now.getTime())
        .sort((a, b) => a.expiresAt.getTime() - b.expiresAt.getTime())
        .slice(0, limit);
      for (const c of due) Object.assign(c, { status: "expired", updatedAt: now });
      return due.map((c) => ({ id: c.id, requestedBy: c.requestedBy }));
    },
  };

  return { repo, cards, notifications };
}
