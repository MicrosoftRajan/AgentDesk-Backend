/* Plan 70d §7: the draft token (HMAC, HKDF key from JWT_SECRET, deterministic, version-bound). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DRAFT_TOKEN_TTL_MS, draftTokenHash, draftTokenKey, issueDraftToken, verifyDraftToken } from "../src/modules/ai/assistant.draft-token";

const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
const KEY = draftTokenKey(SECRET);
const AT = new Date("2026-11-26T05:20:00.000Z");
const INPUT = { conversationId: "9a000000-0000-4000-8000-000000000001", version: 3, updatedAt: AT };

describe("draft token", () => {
  it("round-trips its claims before expiry", () => {
    const token = issueDraftToken(KEY, INPUT);
    assert.deepEqual(verifyDraftToken(KEY, token, new Date(AT.getTime() + 60_000)), {
      conversationId: INPUT.conversationId,
      version: 3,
      expiresAt: AT.getTime() + DRAFT_TOKEN_TTL_MS,
    });
  });

  it("is deterministic: the same saved conversation gives the same token (one draft, one card)", () => {
    assert.equal(issueDraftToken(KEY, INPUT), issueDraftToken(KEY, { ...INPUT }));
    assert.notEqual(issueDraftToken(KEY, INPUT), issueDraftToken(KEY, { ...INPUT, version: 4 }));
    assert.notEqual(issueDraftToken(KEY, INPUT), issueDraftToken(KEY, { ...INPUT, updatedAt: new Date(AT.getTime() + 1) }));
  });

  it("expires after 10 minutes", () => {
    const token = issueDraftToken(KEY, INPUT);
    assert.ok(verifyDraftToken(KEY, token, new Date(AT.getTime() + DRAFT_TOKEN_TTL_MS - 1)));
    assert.equal(verifyDraftToken(KEY, token, new Date(AT.getTime() + DRAFT_TOKEN_TTL_MS)), null);
  });

  it("refuses a tampered payload or signature, another key, and junk", () => {
    const token = issueDraftToken(KEY, INPUT);
    const [payload, signature] = token.split(".") as [string, string];
    const forged = Buffer.from(JSON.stringify([INPUT.conversationId, 9, AT.getTime() + DRAFT_TOKEN_TTL_MS])).toString("base64url");
    const flip = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);
    const other = draftTokenKey(new TextEncoder().encode("another-secret-that-is-long-enough-987654"));
    for (const bad of [`${forged}.${signature}`, `${payload}.${flip(signature)}`, `${payload}.`, `${payload}.${signature}.x`, "", "abc", 42, null, undefined, "x".repeat(400)]) {
      assert.equal(verifyDraftToken(KEY, bad, AT), null, String(bad).slice(0, 40));
    }
    assert.equal(verifyDraftToken(other, token, AT), null);
  });

  it("the key is derived (not the JWT secret itself) and the stored hash is sha256 hex, never the token", () => {
    assert.equal(KEY.length, 32);
    assert.notDeepEqual(KEY, Buffer.from(SECRET).subarray(0, 32));
    const token = issueDraftToken(KEY, INPUT);
    assert.match(draftTokenHash(token), /^[0-9a-f]{64}$/);
    assert.ok(!draftTokenHash(token).includes(token));
  });
});
