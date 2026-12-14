/* Plan 70c: conversation state, the repository rules and the 24-hour / 90-day retention sweeper.
Runs without a database: the contract runs against the in-memory repository here, and against real
PostgreSQL in test/pg/ai-state.pg.test.ts. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { createAiRetentionService } from "../src/modules/ai/ai-retention.service";
import { CONVERSATION_TTL_MS, ConversationState, expiresAtFrom, isLive, REQUEST_RETENTION_DAYS } from "../src/modules/ai/conversation.state";
import { createDrizzleConversationsRepository, RequestMetrics } from "../src/modules/ai/conversations.repository";
import { conversationContract } from "./helpers/conversation-contract";
import { createMemoryConversationsRepository } from "./helpers/memory-conversations";

const A = "a0000000-0000-4000-8000-00000000000a";
const B = "b0000000-0000-4000-8000-00000000000b";

describe("conversation repository contract (in memory)", () => {
  let memory: ReturnType<typeof createMemoryConversationsRepository>;
  conversationContract(async () => {
    memory = createMemoryConversationsRepository();
    return { repo: memory.repo, profileA: A, profileB: B, requestCount: async () => memory.count().requests };
  });
});

describe("expiry rules", () => {
  it("is 24 hours, and a conversation is live strictly before its expiry", () => {
    assert.equal(CONVERSATION_TTL_MS, 86_400_000);
    const now = new Date("2026-12-13T00:00:00Z");
    const expires = expiresAtFrom(now);
    assert.equal(expires.toISOString(), "2026-12-14T00:00:00.000Z");
    assert.equal(isLive(expires, new Date(expires.getTime() - 1)), true);
    assert.equal(isLive(expires, expires), false);
  });

  it("keeps request metrics 90 days", () => {
    assert.equal(REQUEST_RETENTION_DAYS, 90);
  });
});

describe("conversation state holds no free text", () => {
  const ID = "2a000000-0000-4000-8000-000000000001";

  it("accepts handles, their targets, dates, times, a draft and remembered turns", () => {
    const state = ConversationState.parse({
      handles: { D1: { type: "doctor", id: ID }, S1: { type: "slot", doctorId: ID, date: "2026-12-14", startTime: "16:00" } },
      entities: { doctor: "D1", date: "2026-12-14", time: "16:00" },
      draft: { action: "book", doctor: "D1", slot: "S1" },
      turns: [{ intent: "BOOK_APPOINTMENT", template: "question.which_slot", handles: ["S1"] }],
    });
    assert.equal(state.handles.D1?.type, "doctor");
  });

  for (const [label, value] of [
    ["a typed message", { message: "Priya ka appointment kal 4 baje" }],
    ["a name as an entity", { entities: { patientName: "Priya" } }],
    ["a search term", { entities: { query: "Priya" } }],
    ["a name in place of a date", { entities: { date: "Priya" } }],
    ["a phone number as a handle", { handles: { "9876543210": { type: "patient", id: ID } } }],
    ["a handle with the wrong prefix", { handles: { D1: { type: "patient", id: ID } } }],
    ["an extra field on a handle target", { handles: { P1: { type: "patient", id: ID, name: "Priya" } } }],
    ["text inside a turn", { turns: [{ template: "question.which_doctor", handles: [], text: "which doctor?" }] }],
    ["more than six turns", { turns: Array.from({ length: 7 }, () => ({ template: "answer.help", handles: [] })) }],
  ] as const) {
    it(`refuses ${label}`, () => {
      assert.equal(ConversationState.safeParse(value).success, false);
    });
  }
});

describe("the Drizzle repository validates before it touches the database", () => {
  /* A database client that fails the test if it is used at all. */
  const touched: string[] = [];
  const db = new Proxy({}, {
    get(_target, prop) {
      touched.push(String(prop));
      throw new Error(`database touched: ${String(prop)}`);
    },
  }) as never;
  const repo = createDrizzleConversationsRepository(db);
  const conversationId = "c0000000-0000-4000-8000-00000000000c";

  beforeEach(() => {
    touched.length = 0;
  });

  it("refuses raw or invalid last_reply values with a validation error and no query", async () => {
    for (const lastReply of [
      { v: 1, kind: "answer", template: "answer.help", language: "en", text: "Booked with Dr Rao" },
      { v: 1, kind: "answer", template: "draft.book", language: "en" },
      "Your visit is booked",
      { v: 1, kind: "draft", template: "draft.book", language: "en", draft: { action: "book", doctor: "D1", draftToken: "abc" } },
    ]) {
      await assert.rejects(repo.update(conversationId, A, 0, { lastReply: lastReply as never }, new Date()), (e: Error) => e.name === "ZodError");
    }
    assert.deepEqual(touched, []);
  });

  it("refuses free text in the state, and request metrics with text or tool arguments, with no query", async () => {
    await assert.rejects(repo.update(conversationId, A, 0, { state: { note: "x" } as never }, new Date()));
    await assert.rejects(repo.finishRequest(conversationId, { ...validMetrics(), tools: [{ name: "find_patient", ok: true, ms: 3, args: { query: "Priya" } }] } as never, new Date()));
    await assert.rejects(repo.finishRequest(conversationId, { ...validMetrics(), outcome: "Booked for Priya" } as never, new Date()));
    assert.deepEqual(touched, []);
  });
});

function validMetrics() {
  return RequestMetrics.parse({ outcome: "answer", provider: "cohere", model: "m", rounds: 1, tools: [], inputTokens: 1, outputTokens: 1, latencyMs: 1, retries: 0 });
}

describe("AI retention sweeper", () => {
  const NOW = new Date("2026-12-13T05:00:00.000Z");
  let logs: string[];

  beforeEach(() => {
    logs = [];
    mock.method(console, "log", (...args: unknown[]) => void logs.push(args.join(" ")));
    mock.method(console, "error", (...args: unknown[]) => void logs.push(args.join(" ")));
    mock.method(console, "warn", (...args: unknown[]) => void logs.push(args.join(" ")));
  });
  afterEach(() => mock.restoreAll());

  it("deletes expired conversations and 90-day-old metrics, and logs counts only", async () => {
    const memory = createMemoryConversationsRepository();
    const { repo } = memory;
    const old = await repo.create({ profileId: A, role: "patient", surface: "patient", language: "hi" }, new Date(NOW.getTime() - 25 * 3_600_000));
    const live = await repo.create({ profileId: B, role: "patient", surface: "patient", language: "en" }, new Date(NOW.getTime() - 23 * 3_600_000 - 59 * 60_000));
    const base = { profileId: A, role: "patient" as const, surface: "patient" as const };
    await repo.startRequest({ ...base, conversationId: old.id, clientMessageId: "11111111-1111-4111-8111-111111111111" }, new Date(NOW.getTime() - 91 * 86_400_000));
    await repo.startRequest({ ...base, conversationId: old.id, clientMessageId: "22222222-2222-4222-8222-222222222222" }, new Date(NOW.getTime() - 89 * 86_400_000));

    const result = await createAiRetentionService({ repo, clock: () => NOW }).sweep();

    assert.deepEqual(result, { conversations: 1, requests: 1 });
    assert.equal(memory.count().conversations, 1);
    assert.ok(await repo.get(live.id, B, NOW));
    assert.deepEqual(logs, ["AI retention sweep removed 1 conversation(s) and 1 request record(s)"]);
    for (const line of logs) {
      assert.doesNotMatch(line, /[0-9a-f]{8}-[0-9a-f]{4}-/i);
      assert.doesNotMatch(line, new RegExp(`${A}|${B}|${old.id}|${live.id}`));
    }
  });

  it("works in batches until a batch comes back short", async () => {
    const calls: number[] = [];
    let left = 1_234;
    const repo = {
      async deleteExpiredConversations(_now: Date, limit: number) {
        calls.push(limit);
        const n = Math.min(limit, left);
        left -= n;
        return n;
      },
      async deleteRequestsBefore() {
        return 0;
      },
    };
    const result = await createAiRetentionService({ repo, clock: () => NOW, batchSize: 500 }).sweep();
    assert.equal(result.conversations, 1_234);
    assert.deepEqual(calls, [500, 500, 500]);
  });

  it("never throws, and logs an error code only (no message, no data)", async () => {
    const failure = Object.assign(new Error("delete from ai_conversations where profile_id = 'a0000000-…' Priya"), { code: "57014" });
    const repo = {
      deleteExpiredConversations: async () => Promise.reject(failure),
      deleteRequestsBefore: async () => Promise.reject(failure),
    };
    const result = await createAiRetentionService({ repo, clock: () => NOW }).sweep();
    assert.deepEqual(result, { conversations: 0, requests: 0 });
    assert.deepEqual(logs, ["AI conversation sweep failed: 57014", "AI request metrics sweep failed: 57014"]);
  });

  it("stays silent when there is nothing to delete", async () => {
    const memory = createMemoryConversationsRepository();
    await createAiRetentionService({ repo: memory.repo, clock: () => NOW }).sweep();
    assert.deepEqual(logs, []);
  });
});
