import type { RequestHandler } from "express";
import { AppError } from "../common/http";
import { logSecurityEvent } from "../common/security-log";
import type { UserRole } from "../models/enums";
import { verifyAccessToken, type AccessClaims } from "../utils/jwt";

declare global {
  namespace Express {
    interface Locals {
      auth?: AccessClaims;
    }
  }
}

// Deifine the staff role as const treat the value as it is
export const STAFF_ROLES = ["admin", "receptionist", "doctor"] as const satisfies readonly UserRole[];

/* Resusable error and occurs only when the Auth is failed */
const invalidToken = () => new AppError(401, "AUTH_INVALID_TOKEN", "Sign in again");

/* Plan 82: what the database says about an account now, or undefined when it is gone. */
export type AccountAccess = { role: UserRole; tokenVersion: number; disabled: boolean };
export type CurrentAccess = (userId: string) => Promise<AccountAccess | undefined>;

/* Plans 81 and 82: true when a token still matches the stored account. A token would otherwise keep
working until it expires after a role change, a password reset or the account being disabled. Checked
for every signed-in request and live connection. Throws when the account can't be read. */
export async function tokenIsCurrent(claims: AccessClaims, currentAccess: CurrentAccess | undefined): Promise<boolean> {
  if (!currentAccess) return true;
  const account = await currentAccess(claims.userId);
  if (account && !account.disabled && account.role === claims.role && account.tokenVersion === (claims.version ?? 0)) return true;
  // Only a wrong role is worth an event: old tokens are normal on a person's other devices after a reset.
  if (account?.role !== claims.role) logSecurityEvent({ event: "stale_role_token", userId: account ? claims.userId : undefined, role: claims.role });
  return false;
}

// Create a Middleware
export function createAuthMiddleware(secret: Uint8Array, clock: () => Date, currentAccess?: CurrentAccess) {

  // it's run every API request
  const requireAuth: RequestHandler = async (req, res, next) => {

    const header = req.get("authorization");
    // check the token fornat
    const match = header ? /^Bearer ([A-Za-z0-9._-]+)$/i.exec(header) : null;
    if (!match) return next(invalidToken());
    let claims: AccessClaims;
    try {
      claims = await verifyAccessToken(match[1]!, secret, clock());
    } catch {
      return next(invalidToken());
    }
    // 401 makes the app refresh its token, which carries the new role or signs the person out.
    try {
      if (!(await tokenIsCurrent(claims, currentAccess))) return next(invalidToken());
    } catch (error) {
      return next(error);
    }
    res.locals.auth = claims;
    next();
  };


  const requireRole =
    (...roles: readonly UserRole[]): RequestHandler =>
      (_req, res, next) => {
        const auth = res.locals.auth;
        if (!auth) return next(invalidToken());
        if (!roles.includes(auth.role)) {
          return next(new AppError(403, "AUTH_INSUFFICIENT_ROLE", "You do not have access to this"));
        }
        next();
      };

  return { requireAuth, requireRole };
}
