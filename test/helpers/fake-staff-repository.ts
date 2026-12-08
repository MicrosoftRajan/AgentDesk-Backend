import { randomUUID } from "node:crypto";
import type { UserRole } from "../../src/models/enums";
import { DuplicateAccountError } from "../../src/modules/auth/auth.repository";
import type { ChangeRoleResult, NewStaffMember, StaffRepository } from "../../src/modules/staff/staff.repository";
import { STAFF_ROLES, type StaffMember, type SwitchableRole } from "../../src/modules/staff/staff.types";

/* In-memory staff accounts for the plan 40 API tests. Mirrors the Drizzle repository's rules. */
export class FakeStaffRepository implements StaffRepository {
  readonly members = new Map<string, StaffMember>();
  readonly inviteTokens: Array<{ userId: string; tokenHash: string; expiresAt: Date; usedAt: Date | null }> = [];
  readonly refreshTokens: Array<{ userId: string; revokedAt: Date | null }> = [];
  readonly doctorRows: Array<{ profileId: string; specialization: string }> = [];

  add(id: string, role: UserRole, extra: Partial<StaffMember> = {}) {
    const member: StaffMember = {
      id,
      fullName: `Person ${id.slice(0, 4)}`,
      email: `${id.slice(0, 8)}@example.invalid`,
      phone: null,
      role,
      invitePending: false,
      emailVerified: true,
      doctorId: role === "doctor" ? randomUUID() : null,
      createdAt: "2026-11-01T00:00:00.000Z",
      ...extra,
    };
    this.members.set(id, member);
    return member;
  }

  async list(filter: { search?: string; role?: (typeof STAFF_ROLES)[number]; limit: number; offset: number }) {
    const term = filter.search?.toLowerCase();
    const all = [...this.members.values()]
      .filter((m) => (filter.role ? m.role === filter.role : (STAFF_ROLES as readonly string[]).includes(m.role)))
      .filter((m) => !term || m.fullName.toLowerCase().includes(term) || m.email.toLowerCase().includes(term))
      .sort((a, b) => a.fullName.localeCompare(b.fullName));
    return { items: all.slice(filter.offset, filter.offset + filter.limit).map((m) => ({ ...m })), total: all.length };
  }

  async findById(id: string) {
    const m = this.members.get(id);
    return m ? { ...m } : undefined;
  }

  async create(input: NewStaffMember) {
    const all = [...this.members.values()];
    if (all.some((m) => m.email.toLowerCase() === input.email.toLowerCase())) throw new DuplicateAccountError("email");
    if (input.phone !== null && all.some((m) => m.phone === input.phone)) throw new DuplicateAccountError("phone");
    const id = randomUUID();
    const member = this.add(id, input.role, {
      fullName: input.fullName,
      email: input.email,
      phone: input.phone,
      invitePending: true,
      emailVerified: false,
      doctorId: input.doctor ? randomUUID() : null,
    });
    if (input.doctor) this.doctorRows.push({ profileId: id, specialization: input.doctor.specialization });
    this.inviteTokens.push({ userId: id, tokenHash: input.invite.tokenHash, expiresAt: input.invite.expiresAt, usedAt: null });
    return { ...member };
  }

  async replaceInviteToken(input: { userId: string; tokenHash: string; expiresAt: Date; now: Date }) {
    for (const t of this.inviteTokens) if (t.userId === input.userId && !t.usedAt) t.usedAt = input.now;
    this.inviteTokens.push({ userId: input.userId, tokenHash: input.tokenHash, expiresAt: input.expiresAt, usedAt: null });
  }

  async changeRole({ id, role, now }: { id: string; role: SwitchableRole; now: Date }): Promise<ChangeRoleResult> {
    const target = this.members.get(id);
    if (!target) return { status: "not_found" };
    if (target.role !== "admin" && target.role !== "receptionist") return { status: "not_allowed" };
    if (target.role === role) return { status: "ok", member: { ...target } };
    const admins = [...this.members.values()].filter((m) => m.role === "admin").length;
    if (target.role === "admin" && admins <= 1) return { status: "last_admin" };
    target.role = role;
    for (const r of this.refreshTokens) if (r.userId === id && !r.revokedAt) r.revokedAt = now;
    return { status: "ok", member: { ...target } };
  }
}
