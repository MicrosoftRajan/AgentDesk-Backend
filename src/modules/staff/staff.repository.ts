import { and, asc, count, eq, ilike, inArray, isNull, or, type SQL } from "drizzle-orm";
import { uniqueViolation } from "../../common/db-errors";
import type { Database } from "../../config/database";
import { doctors, passwordResetTokens, profiles, refreshTokens, users } from "../../models";
import { DuplicateAccountError } from "../auth/auth.repository";
import { INVITE_PENDING_HASH, STAFF_ROLES, type DoctorDetails, type StaffMember, type StaffRole, type SwitchableRole } from "./staff.types";

/* Plan 40. Staff accounts: list, add with an invitation token, change role (admin ↔ receptionist).
Each write is one transaction. */

export type NewStaffMember = {
  fullName: string;
  email: string;
  phone: string | null;
  role: StaffRole;
  doctor?: DoctorDetails;
  invite: { tokenHash: string; expiresAt: Date };
};

export type ChangeRoleResult = { status: "ok"; member: StaffMember } | { status: "not_found" } | { status: "not_allowed" } | { status: "last_admin" };

export interface StaffRepository {
  list(filter: { search?: string; role?: StaffRole; limit: number; offset: number }): Promise<{ items: StaffMember[]; total: number }>;
  /* Any account, staff or not, so the service can explain a refusal. undefined if it doesn't exist. */
  findById(id: string): Promise<StaffMember | undefined>;
  /* users + profiles (+ doctors) + an invitation token, all or nothing. Throws DuplicateAccountError. */
  create(input: NewStaffMember): Promise<StaffMember>;
  /* A fresh invitation link: earlier unused links stop working. */
  replaceInviteToken(input: { userId: string; tokenHash: string; expiresAt: Date; now: Date }): Promise<void>;
  /* Locks every admin profile, so two admins demoting each other at once can't leave zero admins.
  On success, the person's refresh tokens are revoked in the same transaction. */
  changeRole(input: { id: string; role: SwitchableRole; now: Date }): Promise<ChangeRoleResult>;
}

type Db = Database["db"];

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

const memberColumns = {
  id: profiles.id,
  fullName: profiles.fullName,
  email: users.email,
  phone: profiles.phone,
  role: profiles.role,
  passwordHash: users.passwordHash,
  emailVerifiedAt: users.emailVerifiedAt,
  doctorId: doctors.id,
  createdAt: users.createdAt,
};

type MemberRow = {
  id: string;
  fullName: string;
  email: string;
  phone: string | null;
  role: StaffMember["role"];
  passwordHash: string;
  emailVerifiedAt: Date | null;
  doctorId: string | null;
  createdAt: Date;
};

/* The password hash never leaves this file: only whether the invitation is still pending. */
export function toMember(row: MemberRow): StaffMember {
  return {
    id: row.id,
    fullName: row.fullName,
    email: row.email,
    phone: row.phone,
    role: row.role,
    invitePending: row.passwordHash === INVITE_PENDING_HASH,
    emailVerified: row.emailVerifiedAt !== null,
    doctorId: row.doctorId,
    createdAt: row.createdAt.toISOString(),
  };
}

export function createDrizzleStaffRepository(db: Db): StaffRepository {
  const base = (tx: Pick<Db, "select"> = db) =>
    tx.select(memberColumns).from(profiles).innerJoin(users, eq(users.id, profiles.id)).leftJoin(doctors, eq(doctors.profileId, profiles.id));

  async function findById(id: string, tx: Pick<Db, "select"> = db) {
    const [row] = await base(tx).where(eq(profiles.id, id)).limit(1);
    return row ? toMember(row) : undefined;
  }

  return {
    async list(filter) {
      const conditions: SQL[] = [filter.role ? eq(profiles.role, filter.role) : inArray(profiles.role, [...STAFF_ROLES])];
      if (filter.search) {
        const term = `%${escapeLike(filter.search)}%`;
        conditions.push(or(ilike(profiles.fullName, term), ilike(users.email, term))!);
      }
      const where = and(...conditions);
      const [rows, totals] = await Promise.all([
        base().where(where).orderBy(asc(profiles.fullName), asc(profiles.id)).limit(filter.limit).offset(filter.offset),
        db.select({ total: count() }).from(profiles).innerJoin(users, eq(users.id, profiles.id)).where(where),
      ]);
      return { items: rows.map(toMember), total: totals[0]?.total ?? 0 };
    },

    findById: (id) => findById(id),

    async create(input) {
      let id: string;
      try {
        id = await db.transaction(async (tx) => {
          const [user] = await tx
            .insert(users)
            .values({ email: input.email, passwordHash: INVITE_PENDING_HASH })
            .returning({ id: users.id });
          await tx.insert(profiles).values({ id: user!.id, fullName: input.fullName, phone: input.phone, role: input.role });
          if (input.doctor) {
            await tx.insert(doctors).values({
              profileId: user!.id,
              specialization: input.doctor.specialization,
              qualification: input.doctor.qualification,
              experienceYears: input.doctor.experienceYears,
              consultationFee: input.doctor.consultationFee.toFixed(2),
            });
          }
          await tx.insert(passwordResetTokens).values({ userId: user!.id, tokenHash: input.invite.tokenHash, expiresAt: input.invite.expiresAt });
          return user!.id;
        });
      } catch (error) {
        const constraint = uniqueViolation(error);
        if (constraint === "users_email_lower_unique") throw new DuplicateAccountError("email");
        if (constraint === "profiles_phone_unique") throw new DuplicateAccountError("phone");
        throw error;
      }
      const member = await findById(id);
      if (!member) throw new Error("Staff member missing after insert");
      return member;
    },

    replaceInviteToken: ({ userId, tokenHash, expiresAt, now }) =>
      db.transaction(async (tx) => {
        await tx
          .update(passwordResetTokens)
          .set({ usedAt: now })
          .where(and(eq(passwordResetTokens.userId, userId), isNull(passwordResetTokens.usedAt)));
        await tx.insert(passwordResetTokens).values({ userId, tokenHash, expiresAt });
      }),

    changeRole: ({ id, role, now }) =>
      db.transaction(async (tx): Promise<ChangeRoleResult> => {
        // Lock the admins first (sorted, so concurrent changes queue instead of deadlocking).
        const admins = await tx
          .select({ id: profiles.id })
          .from(profiles)
          .where(eq(profiles.role, "admin"))
          .orderBy(asc(profiles.id))
          .for("update");
        const [target] = await tx.select({ role: profiles.role }).from(profiles).where(eq(profiles.id, id)).for("update");
        if (!target) return { status: "not_found" };
        if (target.role !== "admin" && target.role !== "receptionist") return { status: "not_allowed" };
        if (target.role === role) {
          const member = await findById(id, tx);
          return { status: "ok", member: member! };
        }
        if (target.role === "admin" && admins.length <= 1) return { status: "last_admin" };

        await tx.update(profiles).set({ role, updatedAt: now }).where(eq(profiles.id, id));
        await tx
          .update(refreshTokens)
          .set({ revokedAt: now })
          .where(and(eq(refreshTokens.userId, id), isNull(refreshTokens.revokedAt)));
        const member = await findById(id, tx);
        return { status: "ok", member: member! };
      }),
  };
}
