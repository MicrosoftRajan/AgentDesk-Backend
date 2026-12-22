/* Plan 81: one line per security event, for monitoring and alerts: `[security] {"event":…}`.
Plan 82: most events are also kept in the security_events table.

Only an event code, account IDs and roles. Never an email, name, phone number, address, token, IP or
anything a person typed, so the type below has no free-text field. These are not the clinic's history
log (action_history). */
import type { UserRole } from "../models/enums";
import { STORED_SECURITY_EVENTS } from "../models/security-events";
import { errorCode } from "./error-code";

export type StoredSecurityEvent = (typeof STORED_SECURITY_EVENTS)[number];

export type SecurityEvent = {
  /* auth_rate_limited is only logged: anyone can cause it without limit, so it must not fill a table. */
  event: StoredSecurityEvent | "auth_rate_limited";
  /* Who did it (or whose account it was, for a failed sign-in). */
  userId?: string;
  role?: UserRole;
  targetUserId?: string;
  targetRole?: UserRole;
};

export type SecurityEventStore = (row: { event: StoredSecurityEvent; actorId?: string; targetId?: string }) => Promise<unknown>;

let store: SecurityEventStore | undefined;

/* Set once at startup (index.ts). Without it, events are only logged. */
export function setSecurityEventStore(next: SecurityEventStore | undefined): void {
  store = next;
}

/* `saved`: the caller already wrote the row in the same transaction as the change itself. Otherwise
the row is written in the background, and a failure never affects the request. */
export function logSecurityEvent({ event, userId, role, targetUserId, targetRole }: SecurityEvent, options: { saved?: boolean } = {}): void {
  console.warn(`[security] ${JSON.stringify({ event, userId, role, targetUserId, targetRole })}`);
  if (!store || options.saved || event === "auth_rate_limited") return;
  store({ event, actorId: userId, targetId: targetUserId }).catch((error) => console.error(`security event not saved: ${errorCode(error)}`));
}
