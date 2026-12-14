/* Plan 70c: the behaviour every ConversationsRepository must have (docs/09 §10). Registered by the unit
suite (in-memory repository) and the PostgreSQL suite (Drizzle repository), so both are held to the
same rules: 24-hour expiry, expiry before the sweep, no revival, versions, one row per user and
surface, idempotent client message ids, and zod on every write. */
import assert from "node:assert/strict";
import { it } from "node:test";
import type { ConversationsRepository, RequestMetricsValue } from "../../src/modules/ai/conversations.repository";
import type { ReplyDescriptor } from "../../src/modules/ai/reply-descriptor";

export type ContractEnv = {
  repo: ConversationsRepository;
  /* Two different users' profile ids. */
  profileA: string;
  profileB: string;
  requestCount: () => Promise<number>;
};

const T0 = new Date("2026-12-13T05:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const H = 60;
const MSG1 = "11111111-1111-4111-8111-111111111111";
const MSG2 = "22222222-2222-4222-8222-222222222222";

const QUESTION: ReplyDescriptor = { v: 1, kind: "question", template: "question.which_doctor", language: "hinglish", choices: ["D1", "D2"] };
const METRICS: RequestMetricsValue = { outcome: "question", provider: "cohere", model: "command-a", rounds: 1, tools: [{ name: "search_doctors", ok: true, ms: 40 }], inputTokens: 900, outputTokens: 60, latencyMs: 1200, retries: 0 };

export function conversationContract(setup: () => Promise<ContractEnv>) {
  const fresh = async () => {
    const env = await setup();
    const conversation = await env.repo.create({ profileId: env.profileA, role: "receptionist", surface: "staff", language: "en" }, T0);
    return { ...env, conversation };
  };

  it("creates a conversation that expires 24 hours after it was created", async () => {
    const { repo, profileA, conversation } = await fresh();
    assert.equal(conversation.version, 0);
    assert.equal(conversation.step, "idle");
    assert.equal(conversation.expiresAt.toISOString(), at(24 * H).toISOString());
    assert.deepEqual(conversation.state, { handles: {}, entities: {}, turns: [] });
    assert.equal((await repo.get(conversation.id, profileA, at(1)))?.id, conversation.id);
  });

  it("keeps a conversation 23 h 59 m after the last activity and deletes it at 24 h 01 m", async () => {
    const { repo, profileA, conversation } = await fresh();
    assert.equal(await repo.deleteExpiredConversations(at(24 * H - 1), 100), 0);
    assert.ok(await repo.get(conversation.id, profileA, at(24 * H - 1)));
    assert.equal(await repo.deleteExpiredConversations(at(24 * H + 1), 100), 1);
    assert.equal(await repo.get(conversation.id, profileA, at(24 * H + 1)), null);
  });

  it("moves expires_at to now + 24 h on every successful update", async () => {
    const { repo, profileA, conversation } = await fresh();
    const result = await repo.update(conversation.id, profileA, 0, { step: "gathering", intent: "BOOK_APPOINTMENT" }, at(20 * H));
    assert.equal(result.status, "updated");
    assert.equal(result.status === "updated" && result.conversation.expiresAt.toISOString(), at(44 * H).toISOString());
    assert.equal(result.status === "updated" && result.conversation.version, 1);
    /* Past the original expiry, still live. */
    assert.ok(await repo.get(conversation.id, profileA, at(30 * H)));
    assert.equal(await repo.deleteExpiredConversations(at(30 * H), 100), 0);
  });

  it("treats an expired conversation as missing before the sweeper runs, and never revives it", async () => {
    const { repo, profileA, conversation } = await fresh();
    assert.equal(await repo.get(conversation.id, profileA, at(24 * H + 1)), null);
    const result = await repo.update(conversation.id, profileA, 0, { step: "gathering" }, at(24 * H + 1));
    assert.deepEqual(result, { status: "not_found" });
    /* The failed update did not move expires_at: the sweep still removes the row. */
    assert.equal(await repo.deleteExpiredConversations(at(24 * H + 2), 100), 1);
  });

  it("an update racing the sweeper gets not_found and recreates nothing", async () => {
    const { repo, profileA, conversation } = await fresh();
    assert.equal(await repo.deleteExpiredConversations(at(24 * H + 1), 100), 1);
    assert.deepEqual(await repo.update(conversation.id, profileA, 0, { step: "gathering" }, at(24 * H + 1)), { status: "not_found" });
    assert.equal(await repo.get(conversation.id, profileA, at(24 * H + 1)), null);
    assert.equal(await repo.deleteExpiredConversations(at(48 * H), 100), 0);
  });

  it("lets only one of two updates from the same version through; the other is stale", async () => {
    const { repo, profileA, conversation } = await fresh();
    const first = await repo.update(conversation.id, profileA, 0, { step: "gathering" }, at(1));
    const second = await repo.update(conversation.id, profileA, 0, { step: "awaiting_choice" }, at(2));
    assert.equal(first.status, "updated");
    assert.deepEqual(second, { status: "stale" });
    assert.equal((await repo.get(conversation.id, profileA, at(3)))?.step, "gathering");
  });

  it("hides a conversation from every other user", async () => {
    const { repo, profileB, conversation } = await fresh();
    assert.equal(await repo.get(conversation.id, profileB, at(1)), null);
    assert.deepEqual(await repo.update(conversation.id, profileB, 0, { step: "gathering" }, at(1)), { status: "not_found" });
    assert.equal(await repo.end(conversation.id, profileB), false);
  });

  it("keeps one conversation per user and surface: a new one replaces the old", async () => {
    const { repo, profileA, conversation } = await fresh();
    const next = await repo.create({ profileId: profileA, role: "receptionist", surface: "staff", language: "hi" }, at(5));
    assert.notEqual(next.id, conversation.id);
    assert.equal(await repo.get(conversation.id, profileA, at(6)), null);
    const doctorSide = await repo.create({ profileId: profileA, role: "receptionist", surface: "doctor", language: "en" }, at(6));
    assert.ok(await repo.get(next.id, profileA, at(7)));
    assert.ok(await repo.get(doctorSide.id, profileA, at(7)));
  });

  it("ends a conversation", async () => {
    const { repo, profileA, conversation } = await fresh();
    assert.equal(await repo.end(conversation.id, profileA), true);
    assert.equal(await repo.get(conversation.id, profileA, at(1)), null);
    assert.equal(await repo.end(conversation.id, profileA), false);
  });

  it("recognises a retried message: in progress first, then the stored reply, with no second metrics row", async () => {
    const { repo, profileA, conversation, requestCount } = await fresh();
    const before = await requestCount();
    const input = { conversationId: conversation.id, profileId: profileA, role: "receptionist" as const, surface: "staff" as const, clientMessageId: MSG1 };
    const started = await repo.startRequest(input, at(1));
    assert.equal(started.status, "started");
    assert.deepEqual(await repo.startRequest(input, at(1)), { status: "in_progress" });
    const updated = await repo.update(conversation.id, profileA, 0, { step: "awaiting_choice", lastClientMessageId: MSG1, lastReply: QUESTION }, at(2));
    assert.equal(updated.status, "updated");
    await repo.finishRequest(started.status === "started" ? started.requestId : "", METRICS, at(2));
    assert.deepEqual(await repo.startRequest(input, at(3)), { status: "duplicate", outcome: "question", lastReply: QUESTION });
    assert.equal(await requestCount(), before + 1);
    /* A different message id is a new request. */
    assert.equal((await repo.startRequest({ ...input, clientMessageId: MSG2 }, at(4))).status, "started");
    assert.equal(await requestCount(), before + 2);
  });

  it("refuses an invalid reply descriptor or state before anything is written", async () => {
    const { repo, profileA, conversation } = await fresh();
    const bad = [
      { lastReply: { ...QUESTION, message: "Dr Priya is free at 4" } },
      { lastReply: { v: 1, kind: "answer", template: "draft.book", language: "en" } },
      { lastReply: { v: 1, kind: "answer", template: "answer.help", language: "en", args: { date: "Priya" } } },
      { state: { handles: {}, entities: { patientName: "Priya" }, turns: [] } },
      { state: { handles: { P1: { type: "doctor", id: "2a000000-0000-4000-8000-000000000001" } }, entities: {}, turns: [] } },
    ];
    for (const patch of bad) {
      await assert.rejects(repo.update(conversation.id, profileA, 0, patch as never, at(1)));
    }
    const after = await repo.get(conversation.id, profileA, at(2));
    assert.equal(after?.version, 0);
    assert.equal(after?.lastReply, null);
  });

  it("keeps request metrics 90 days: deleteRequestsBefore removes only older rows", async () => {
    const { repo, profileA, conversation, requestCount } = await fresh();
    const base = { conversationId: conversation.id, profileId: profileA, role: "receptionist" as const, surface: "staff" as const };
    await repo.startRequest({ ...base, clientMessageId: MSG1 }, at(0));
    await repo.startRequest({ ...base, clientMessageId: MSG2 }, at(10 * H));
    const before = await requestCount();
    assert.equal(await repo.deleteRequestsBefore(at(5 * H), 100), 1);
    assert.equal(await requestCount(), before - 1);
  });
}
