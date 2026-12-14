/* Plan 70d §7: the token that lets a staff member send one verified draft for approval.

- HMAC-SHA256 over {conversation id, version, expiry}. The key is derived from JWT_SECRET with HKDF
  and its own label, so no new environment variable is needed and the key never leaves the server.
- Deterministic: the expiry is the saved conversation's updatedAt + 10 minutes. A replayed draft
  reply therefore carries the SAME token, so one draft can't produce two cards (POST /ai/actions
  stores the token's sha256 in ai_actions.draft_token_hash, which is unique).
- Bound to the conversation version: any later change to the conversation makes the token invalid.
The token is returned in a reply and never stored or logged. */
import { createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";

export const DRAFT_TOKEN_TTL_MS = 10 * 60 * 1000;
const LABEL = "agentdesk.ai.draft.v1";

export type DraftTokenClaims = { conversationId: string; version: number; expiresAt: number };

export function draftTokenKey(jwtSecret: Uint8Array): Buffer {
  return Buffer.from(hkdfSync("sha256", jwtSecret, Buffer.alloc(0), LABEL, 32));
}

const b64 = (buf: Buffer) => buf.toString("base64url");
const sign = (key: Buffer, payload: string) => createHmac("sha256", key).update(payload).digest();

export function issueDraftToken(key: Buffer, input: { conversationId: string; version: number; updatedAt: Date }): string {
  const claims: DraftTokenClaims = {
    conversationId: input.conversationId,
    version: input.version,
    expiresAt: input.updatedAt.getTime() + DRAFT_TOKEN_TTL_MS,
  };
  const payload = b64(Buffer.from(JSON.stringify([claims.conversationId, claims.version, claims.expiresAt])));
  return `${payload}.${b64(sign(key, payload))}`;
}

/* The claims of a genuine, unexpired token; null for anything else. */
export function verifyDraftToken(key: Buffer, token: unknown, now: Date): DraftTokenClaims | null {
  if (typeof token !== "string" || token.length > 300) return null;
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined) return null;
  const expected = sign(key, payload);
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) return null;
  const [conversationId, version, expiresAt] = parsed as [unknown, unknown, unknown];
  if (typeof conversationId !== "string" || !Number.isInteger(version) || typeof expiresAt !== "number") return null;
  if (expiresAt <= now.getTime()) return null;
  return { conversationId, version: version as number, expiresAt };
}

/* What ai_actions.draft_token_hash stores: never the token itself. */
export const draftTokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
