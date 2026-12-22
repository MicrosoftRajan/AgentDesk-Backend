import { and, asc, count, eq, gt, gte, ilike, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { uniqueViolation } from "../../common/db-errors";
import type { Database } from "../../config/database";
import { appointments, doctors, passwordResetTokens, profiles, refreshTokens, securityEvents, users } from "../../models";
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
  /* The admin who added them, for the security history (plan 82). */
  actorId: string;
};

export type ChangeRoleResult = { status: "ok"; member: StaffMember } | { status: "not_found" } | { status: "not_allowed" } | { status: "last_admin" };

/* not_admin: the caller was demoted or disabled after their request was let in. */
export type SetDisabledResult = { status: "ok"; member: StaffMember; changed: boolean } | { status: "not_found" } | { status: "not_admin" } | { status: "last_admin" };

export interface StaffRepository {
  list(filter: { search?: string; role?: StaffRole; limit: number; offset: number }): Promise<{ items: StaffMember[]; total: number }>;
  /* Any account, staff or not, so the service can explain a refusal. undefined if it doesn't exist. */
  findById(id: string): Promise<StaffMember | undefined>;
  /* users + profiles (+ doctors) + an invitation token, all or nothing. Throws DuplicateAccountError. */
  create(input: NewStaffMember): Promise<StaffMember>;
  /* A fresh invitation link: earlier unused links stop working. */
  replaceInviteToken(input: { userId: string; tokenHash: string; expiresAt: Date; now: Date }): Promise<void>;
  /* Locks every admin profile, so two admins demoting each other at once can't leave zero admins.
  On success, the person's sessions end in the same transaction. */
  changeRole(input: { id: string; actorId: string; role: SwitchableRole; now: Date }): Promise<ChangeRoleResult>;
  /* Plan 82. Disabling ends every session and cancels open links in one transaction; the last active admin
  can't be disabled. Enabling only lets the person sign in again. */
  setDisabled(input: { id: string; actorId: string; disabled: boolean; now: Date }): Promise<SetDisabledResult>;
  /* A doctor's visits from now on that still have to happen. `time` is HH:MM on `date`. */
  countUpcomingVisits(doctorId: string, from: { date: string; time: string }): Promise<number>;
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
  disabledAt: users.disabledAt,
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
  disabledAt: Date | null;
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
    disabled: row.disabledAt !== null,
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

  type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

  /* Locks every active admin's profile (sorted, so concurrent changes queue instead of deadlocking). */
  const lockActiveAdmins = async (tx: Tx) => {
    await tx.select({ id: profiles.id }).from(profiles).where(eq(profiles.role, "admin")).orderBy(asc(profiles.id)).for("update");
    // Read again after the locks: another admin may have been disabled or demoted while this one waited.
    const rows = await tx
      .select({ id: profiles.id })
      .from(profiles)
      .innerJoin(users, and(eq(users.id, profiles.id), isNull(users.disabledAt)))
      .where(eq(profiles.role, "admin"));
    return rows.map((r) => r.id);
  };

  /* Stops access tokens (the version) and sessions (refresh tokens). The users row is locked first. */
  const endSessions = async (tx: Tx, id: string, now: Date, disabledAt?: Date) => {
    await tx.update(users).set({ tokenVersion: sql`${users.tokenVersion} + 1`, ...(disabledAt ? { disabledAt } : {}) }).where(eq(users.id, id));
    await tx
      .update(refreshTokens)
      .set({ revokedAt: now })
      .where(and(eq(refreshTokens.userId, id), isNull(refreshTokens.revokedAt)));
  };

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
          await tx.insert(securityEvents).values({ event: "staff_created", actorId: input.actorId, targetId: user!.id });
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

    changeRole: ({ id, actorId, role, now }) =>
      db.transaction(async (tx): Promise<ChangeRoleResult> => {
        const admins = await lockActiveAdmins(tx);
        const [target] = await tx.select({ role: profiles.role }).from(profiles).where(eq(profiles.id, id)).for("update");
        if (!target) return { status: "not_found" };
        if (target.role !== "admin" && target.role !== "receptionist") return { status: "not_allowed" };
        if (target.role === role) {
          const member = await findById(id, tx);
          return { status: "ok", member: member! };
        }
        if (target.role === "admin" && admins.every((admin) => admin === id)) return { status: "last_admin" };

        await tx.update(profiles).set({ role, updatedAt: now }).where(eq(profiles.id, id));
        await endSessions(tx, id, now);
        await tx.insert(securityEvents).values({ event: "staff_role_changed", actorId, targetId: id });
        const member = await findById(id, tx);
        return { status: "ok", member: member! };
      }),

    setDisabled: ({ id, actorId, disabled, now }) =>
      db.transaction(async (tx): Promise<SetDisabledResult> => {
        const admins = await lockActiveAdmins(tx);
        if (!admins.includes(actorId)) return { status: "not_admin" };
        await tx.select({ id: users.id }).from(users).where(eq(users.id, id)).for("update");
        const member = await findById(id, tx);
        if (!member || !(STAFF_ROLES as readonly string[]).includes(member.role)) return { status: "not_found" };
        if (member.disabled === disabled) return { status: "ok", member, changed: false };
        if (disabled && member.role === "admin" && admins.every((admin) => admin === id)) return { status: "last_admin" };

        if (disabled) {
          await endSessions(tx, id, now, now);
          await tx
            .update(passwordResetTokens)
            .set({ usedAt: now })
            .where(and(eq(passwordResetTokens.userId, id), isNull(passwordResetTokens.usedAt)));
        } else {
          await tx.update(users).set({ disabledAt: null }).where(eq(users.id, id));
        }
        await tx.insert(securityEvents).values({ event: disabled ? "staff_disabled" : "staff_enabled", actorId, targetId: id });
        return { status: "ok", member: { ...member, disabled }, changed: true };
      }),

    async countUpcomingVisits(doctorId, from) {
      const [row] = await db
        .select({ total: count() })
        .from(appointments)
        .where(
          and(
            eq(appointments.doctorId, doctorId),
            eq(appointments.status, "scheduled"),
            or(gt(appointments.appointmentDate, from.date), and(eq(appointments.appointmentDate, from.date), gte(appointments.startTime, from.time))),
          ),
        );
      return row?.total ?? 0;
    },
  };
}
