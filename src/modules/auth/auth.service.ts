import { errorCode } from "../../common/error-code";
import { AppError } from "../../common/http";
import { logSecurityEvent } from "../../common/security-log";
import type { CurrentAccess } from "../../middleware/authenticate";
import type { UserRole } from "../../models/enums";
import type { EmailSender } from "../../services/email.service";
import { signAccessToken } from "../../utils/jwt";
import { dummyPasswordHash, hashPassword, verifyPassword } from "../../utils/password";
import { generateToken, hashToken } from "../../utils/token";
import type { LiveHub } from "../live/live.hub";
import { INVITE_PENDING_HASH, INVITE_TOKEN_TTL_MS } from "../staff/staff.types";
import { buildAuthLink, passwordResetEmail, staffInvitationEmail, verificationEmail } from "./auth.emails";
import { DuplicateAccountError, type AuthRepository } from "./auth.repository";
import { toSafeUser, type Account, type AuthTokens, type Clock, type SafeUser } from "./auth.types";
import type { ResetPasswordInput, SigninInput, SignupInput } from "./auth.validation";

const RESET_TOKEN_TTL_MS = 15 * 60 * 1000;
const VERIFY_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export type AuthServiceSettings = {
  jwtSecret: Uint8Array;
  accessTokenTtlSeconds: number;
  refreshTokenTtlDays: number;
  frontendUrl: string | undefined;
  appScheme: string;
};

export type Defer = (task: () => Promise<void>) => void;

export type AuthServiceDeps = {
  repo: AuthRepository;
  email: EmailSender;
  settings: AuthServiceSettings;
  clock: Clock;
  defer: Defer;
  /* Plans 81 and 82: reads the stored account for the token check in middleware/authenticate.ts. startServer
  refuses to start without it; tests that don't cover it may leave it out. */
  currentAccess?: CurrentAccess;
  /* Plan 81: a password reset closes the person's open live sockets. */
  live?: { hub: LiveHub };
};

export const deferWithSetImmediate: Defer = (task) => {
  setImmediate(() => {
    task().catch((error) => console.error(`auth background task failed: ${errorCode(error)}`));
  });
};

const invalidCredentials = () => new AppError(401, "INVALID_CREDENTIALS", "Email or password is incorrect");
const invalidRefresh = () => new AppError(401, "INVALID_REFRESH_TOKEN", "Sign in again");

export function createAuthService({ repo, email, settings, clock, defer, live }: AuthServiceDeps) {
  const links = { frontendUrl: settings.frontendUrl, appScheme: settings.appScheme };

  function sendLater(build: () => ReturnType<typeof verificationEmail>) {
    defer(async () => {
      try {
        await email.send(build());
      } catch (error) {
        console.error(`auth email not sent: ${errorCode(error)}`);
      }
    });
  }

  type SessionAccount = Pick<Account, "id" | "role" | "tokenVersion">;

  async function issueAccessToken({ id, role, tokenVersion }: SessionAccount) {
    return signAccessToken({ userId: id, role, version: tokenVersion }, settings.jwtSecret, settings.accessTokenTtlSeconds, clock());
  }

  /* undefined when the account was disabled or its tokens were stopped a moment ago (plan 82). */
  async function issueSession(account: SessionAccount): Promise<AuthTokens | undefined> {
    const now = clock();
    const refresh = generateToken();
    const expiresAt = new Date(now.getTime() + settings.refreshTokenTtlDays * DAY_MS);
    const saved = await repo.createSession({ userId: account.id, tokenVersion: account.tokenVersion, tokenHash: refresh.hash, expiresAt });
    if (!saved) return undefined;
    return {
      accessToken: await issueAccessToken(account),
      accessTokenExpiresIn: settings.accessTokenTtlSeconds,
      refreshToken: refresh.token,
      refreshTokenExpiresAt: expiresAt.toISOString(),
    };
  }

  async function createAccount(input: Omit<SignupInput, "confirmPassword">, role: UserRole) {
    const verification = generateToken();
    const passwordHash = await hashPassword(input.password);
    try {
      const account = await repo.createAccount({
        email: input.email,
        passwordHash,
        fullName: input.fullName,
        phone: input.phone ?? null,
        role,
        verification: { tokenHash: verification.hash, expiresAt: new Date(clock().getTime() + VERIFY_TOKEN_TTL_MS) },
      });
      return { account, verificationToken: verification.token };
    } catch (error) {
      if (error instanceof DuplicateAccountError) {
        throw error.field === "email"
          ? new AppError(409, "EMAIL_TAKEN", "An account with this email already exists")
          : new AppError(409, "PHONE_TAKEN", "An account with this phone number already exists");
      }
      throw error;
    }
  }

  return {
    async signup(input: SignupInput): Promise<{ user: SafeUser; tokens: AuthTokens }> {
      const { account, verificationToken } = await createAccount(input, input.role ?? "patient");
      sendLater(() => verificationEmail(account.email, buildAuthLink(links, "verify-email", verificationToken)));
      const tokens = await issueSession(account);
      if (!tokens) throw invalidCredentials();
      return { user: toSafeUser(account), tokens };
    },

    async signin(input: SigninInput): Promise<{ user: SafeUser; tokens: AuthTokens }> {
      const account = await repo.findAccountByEmail(input.email);

      const ok = await verifyPassword(input.password, account?.passwordHash ?? (await dummyPasswordHash()));
      // Plan 82: a disabled account gets the same reply as a wrong password.
      if (!account || !ok || account.disabled) {
        logSecurityEvent({ event: "signin_failed", userId: account?.id });
        throw invalidCredentials();
      }
      const tokens = await issueSession(account);
      if (!tokens) throw invalidCredentials();
      return { user: toSafeUser(account), tokens };
    },

    async refresh(refreshToken: string): Promise<AuthTokens> {
      const next = generateToken();
      const result = await repo.rotateRefreshToken({
        tokenHash: hashToken(refreshToken),
        newTokenHash: next.hash,
        now: clock(),
      });
      if (result.status === "reused") {
        console.warn(`auth: refresh token reuse detected, family ${result.familyId} revoked`);
        logSecurityEvent({ event: "refresh_token_reused" });
      }
      if (result.status !== "rotated") throw invalidRefresh();

      const account = await repo.findAccountById(result.userId);
      if (!account || account.disabled) throw invalidRefresh();
      return {
        accessToken: await issueAccessToken(account),
        accessTokenExpiresIn: settings.accessTokenTtlSeconds,
        refreshToken: next.token,
        refreshTokenExpiresAt: result.expiresAt.toISOString(),
      };
    },

    async logout(refreshToken: string): Promise<void> {
      await repo.revokeFamilyByToken(hashToken(refreshToken), clock());
    },

    async me(userId: string): Promise<SafeUser> {
      const account = await repo.findAccountById(userId);
      if (!account) throw new AppError(401, "AUTH_INVALID_TOKEN", "Sign in again");
      return toSafeUser(account);
    },

    forgotPassword(emailAddress: string): void {
      defer(async () => {
        const account = await repo.findAccountByEmail(emailAddress);
        if (!account || account.disabled) return;
        // Plan 82: someone who hasn't accepted their invitation gets a new one, not a 15-minute reset link.
        const invited = account.passwordHash === INVITE_PENDING_HASH;
        const reset = generateToken();
        const now = clock();
        await repo.replacePasswordResetToken({
          userId: account.id,
          tokenHash: reset.hash,
          expiresAt: new Date(now.getTime() + (invited ? INVITE_TOKEN_TTL_MS : RESET_TOKEN_TTL_MS)),
          now,
        });
        const link = buildAuthLink(links, "reset-password", reset.token, { invite: invited });
        sendLater(() => (invited ? staffInvitationEmail : passwordResetEmail)(account.email, link));
      });
    },

    async resetPassword(input: ResetPasswordInput): Promise<void> {
      const passwordHash = await hashPassword(input.password);
      const result = await repo.resetPassword({ tokenHash: hashToken(input.token), passwordHash, now: clock() });
      if (result.status !== "ok") {
        throw new AppError(400, "INVALID_RESET_TOKEN", "This reset link is invalid or has expired");
      }
      logSecurityEvent({ event: "password_reset", userId: result.userId });
      // The reset is saved. disconnectUser never throws, so it can't fail the request.
      live?.hub.disconnectUser(result.userId);
    },

    async verifyEmail(token: string): Promise<void> {
      const result = await repo.verifyEmail({ tokenHash: hashToken(token), now: clock() });
      if (result.status !== "ok") {
        throw new AppError(400, "INVALID_VERIFICATION_TOKEN", "This verification link is invalid or has expired");
      }
    },

    async resendVerification(userId: string): Promise<void> {
      const account = await repo.findAccountById(userId);
      if (!account || account.emailVerifiedAt) return;
      const verification = generateToken();
      const now = clock();
      await repo.replaceEmailVerificationToken({
        userId,
        tokenHash: verification.hash,
        expiresAt: new Date(now.getTime() + VERIFY_TOKEN_TTL_MS),
        now,
      });
      sendLater(() => verificationEmail(account.email, buildAuthLink(links, "verify-email", verification.token)));
    },
  };
}

export type AuthService = ReturnType<typeof createAuthService>;
