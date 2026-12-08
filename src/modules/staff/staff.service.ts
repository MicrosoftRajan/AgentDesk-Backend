import { errorCode } from "../../common/error-code";
import { AppError } from "../../common/http";
import type { EmailSender } from "../../services/email.service";
import { generateToken } from "../../utils/token";
import { buildAuthLink, staffInvitationEmail, type LinkSettings } from "../auth/auth.emails";
import { DuplicateAccountError } from "../auth/auth.repository";
import type { Defer } from "../auth/auth.service";
import type { LiveHub } from "../live/live.hub";
import type { StaffRepository } from "./staff.repository";
import { INVITE_TOKEN_TTL_MS, STAFF_ROLES, type Caller, type StaffMember } from "./staff.types";
import type { ChangeRoleBody, CreateStaffBody, ListStaffQuery } from "./staff.validation";

/* Plan 40. Admins add staff (the person sets their own password from an emailed link) and switch
people between admin and receptionist. The route already allows only admins; the rules here are
about whose role may change. Logs carry error codes only: never names, emails or phone numbers. */

export type StaffServiceDeps = {
  repo: StaffRepository;
  email: EmailSender;
  links: LinkSettings;
  clock: () => Date;
  defer: Defer;
  /* Plan 46a. After a role change commits, the person's open live sockets are closed so they
  reconnect with their new role instead of keeping the old one until the token expires. */
  live?: { hub: LiveHub };
};

const notFound = () => new AppError(404, "STAFF_NOT_FOUND", "Staff member not found");
const isStaff = (member: StaffMember) => (STAFF_ROLES as readonly string[]).includes(member.role);

export function createStaffService({ repo, email, links, clock, defer, live }: StaffServiceDeps) {
  function newInvite() {
    const token = generateToken();
    return { token: token.token, tokenHash: token.hash, expiresAt: new Date(clock().getTime() + INVITE_TOKEN_TTL_MS) };
  }

  /* Sent after the response: a failed email never undoes the account, and Resend invite fixes it. */
  function sendInvite(to: string, token: string) {
    defer(async () => {
      try {
        await email.send(staffInvitationEmail(to, buildAuthLink(links, "reset-password", token, { invite: true })));
      } catch (error) {
        console.error(`staff invitation email not sent: ${errorCode(error)}`);
      }
    });
  }

  async function staffMember(id: string) {
    const member = await repo.findById(id);
    if (!member || !isStaff(member)) throw notFound();
    return member;
  }

  return {
    async list(query: ListStaffQuery) {
      const { items, total } = await repo.list({
        search: query.search || undefined,
        role: query.role,
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
      });
      return { items, page: query.page, pageSize: query.pageSize, total };
    },

    get: staffMember,

    async create(input: CreateStaffBody): Promise<StaffMember> {
      const invite = newInvite();
      let member: StaffMember;
      try {
        member = await repo.create({
          fullName: input.fullName,
          email: input.email,
          phone: input.phone ?? null,
          role: input.role,
          doctor: input.doctor,
          invite: { tokenHash: invite.tokenHash, expiresAt: invite.expiresAt },
        });
      } catch (error) {
        if (error instanceof DuplicateAccountError) {
          throw error.field === "email"
            ? new AppError(409, "EMAIL_TAKEN", "An account with this email already exists")
            : new AppError(409, "PHONE_TAKEN", "An account with this phone number already exists");
        }
        throw error;
      }
      sendInvite(member.email, invite.token);
      return member;
    },

    async resendInvite(id: string): Promise<StaffMember> {
      const member = await staffMember(id);
      if (!member.invitePending) throw new AppError(409, "INVITE_NOT_PENDING", "This person has already set a password");
      const invite = newInvite();
      await repo.replaceInviteToken({ userId: member.id, tokenHash: invite.tokenHash, expiresAt: invite.expiresAt, now: clock() });
      sendInvite(member.email, invite.token);
      return member;
    },

    async changeRole(caller: Caller, id: string, input: ChangeRoleBody): Promise<StaffMember> {
      if (caller.userId === id) throw new AppError(409, "SELF_ROLE_CHANGE", "You can't change your own role. Ask another admin.");
      const result = await repo.changeRole({ id, role: input.role, now: clock() });
      switch (result.status) {
        case "ok":
          // The change is committed. Closing sockets never undoes it and never throws.
          try {
            live?.hub.disconnectUser(id);
          } catch {
            // A live-update failure must not fail the saved role change.
          }
          return result.member;
        case "not_found":
          throw notFound();
        case "not_allowed":
          throw new AppError(409, "ROLE_CHANGE_NOT_ALLOWED", "Only admins and receptionists can switch roles. Doctor and patient roles can't be changed.");
        case "last_admin":
          throw new AppError(409, "LAST_ADMIN", "The clinic needs at least one admin. Make someone else an admin first.");
      }
    },
  };
}

export type StaffService = ReturnType<typeof createStaffService>;
