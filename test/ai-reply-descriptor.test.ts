/* Plan 70c §3a / §9: the reply descriptor stored in ai_conversations.last_reply holds no text. */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  REPLY_ARG_KEYS,
  REPLY_ERROR_CODES,
  REPLY_KINDS,
  REPLY_TEMPLATES,
  ReplyDescriptorV1,
  readReplyDescriptor,
  serializeReplyDescriptor,
} from "../src/modules/ai/reply-descriptor";

const answer = { v: 1, kind: "answer", template: "answer.slots", language: "en" } as const;
const accepts = (value: unknown) => ReplyDescriptorV1.safeParse(value).success;

describe("reply descriptor: accepted shapes", () => {
  test("a minimal answer", () => assert.ok(accepts(answer)));

  test("a question with choices", () => {
    assert.ok(
      accepts({ v: 1, kind: "question", template: "question.which_doctor", language: "hinglish", choices: ["D1", "D2", "D3"] }),
    );
  });

  test("a draft with handles, a date and a time", () => {
    assert.ok(
      accepts({
        v: 1,
        kind: "draft",
        template: "draft.book",
        language: "hi",
        args: { doctor: "D1", slot: "S2", date: "2026-12-14", time: "10:30" },
        draft: { action: "book", doctor: "D1", slot: "S2", patient: "P1" },
      }),
    );
  });

  test("an error with an error code", () => {
    assert.ok(accepts({ v: 1, kind: "error", template: "error.tool_failed", language: "en", args: { errorCode: "tool_failed" } }));
  });

  test("serialize returns the parsed copy; read returns null for anything invalid", () => {
    assert.deepEqual(serializeReplyDescriptor(answer), answer);
    assert.throws(() => serializeReplyDescriptor({ ...answer, text: "hello" }));
    assert.equal(readReplyDescriptor(null), null);
    assert.equal(readReplyDescriptor({ ...answer, message: "x" }), null);
    assert.deepEqual(readReplyDescriptor(answer), answer);
  });
});

describe("reply descriptor: refused shapes (no text can be stored)", () => {
  const refused: Array<[string, unknown]> = [
    ["an extra message key", { ...answer, message: "Your booking is ready" }],
    ["an extra text key", { ...answer, text: "hello" }],
    ["an extra label key", { ...answer, label: "Dr Sharma" }],
    ["the draft token", { ...answer, draftToken: "abc" }],
    ["a name key", { ...answer, name: "Priya" }],
    ["an unregistered template", { ...answer, template: "booking.priya" }],
    ["a name as a date", { ...answer, args: { date: "Priya" } }],
    ["a sentence as a date", { ...answer, args: { date: "tomorrow morning please" } }],
    ["an Indian mobile number as a handle", { ...answer, args: { patient: "9876543210" } }],
    ["an email as a handle", { ...answer, args: { doctor: "a@b.in" } }],
    ["a uuid as a handle", { ...answer, args: { appointment: "4b2a1c3e-0000-4000-8000-000000000000" } }],
    ["model reasoning in a choice", { ...answer, kind: "question", template: "question.which_slot", choices: ["<think>"] }],
    ["Devanagari in a time", { ...answer, args: { time: "दस बजे" } }],
    ["a nested argument", { ...answer, args: { doctor: { id: "D1" } } }],
    ["an unknown argument name", { ...answer, args: { note: "D1" } }],
    ["a handle with the wrong prefix", { ...answer, args: { doctor: "P1" } }],
    ["an extra key in the draft", { v: 1, kind: "draft", template: "draft.book", language: "en", draft: { action: "book", doctor: "D1", reason: "x" } }],
    ["more than 8 arguments", { ...answer, args: { doctor: "D1", newDoctor: "D2", patient: "P1", appointment: "A1", slot: "S1", date: "2026-12-14", fromDate: "2026-12-14", toDate: "2026-12-15", newDate: "2026-12-16" } }],
    ["more than 10 choices", { ...answer, kind: "question", template: "question.which_doctor", choices: Array.from({ length: 11 }, (_, i) => `D${i + 1}`) }],
    ["a number above 999", { ...answer, args: { count: 1000 } }],
    ["a fractional number", { ...answer, args: { minutes: 1.5 } }],
    ["a negative number", { ...answer, args: { count: -1 } }],
    ["an unknown error code", { ...answer, kind: "error", template: "error.tool_failed", args: { errorCode: "db said: duplicate key" } }],
    ["an unknown kind", { ...answer, kind: "chat" }],
    ["an unknown language", { ...answer, language: "fr" }],
    ["version 2", { ...answer, v: 2 }],
    ["answer kind on a draft template", { ...answer, template: "draft.book" }],
    ["error kind on a question template", { ...answer, kind: "error", template: "question.which_doctor" }],
    ["draft kind without a draft", { v: 1, kind: "draft", template: "draft.book", language: "en" }],
    ["a draft under question kind", { v: 1, kind: "question", template: "question.which_slot", language: "en", draft: { action: "book", doctor: "D1" } }],
    ["a string root", "Your appointment is booked"],
    ["an array root", [answer]],
  ];
  for (const [label, value] of refused) {
    test(`refuses ${label}`, () => assert.equal(accepts(value), false));
  }
});

describe("reply registry", () => {
  test("every key's kind is its first segment, and is a known kind", () => {
    for (const [key, kind] of Object.entries(REPLY_TEMPLATES)) {
      assert.equal(key.split(".")[0], kind, key);
      assert.ok((REPLY_KINDS as readonly string[]).includes(kind), key);
      assert.match(key, /^(answer|question|draft|refused|error)\.[a-z0-9_]{1,32}(\.[a-z0-9_]{1,32})?$/);
    }
  });

  test("every argument name accepts exactly its declared type", () => {
    const good: Record<string, unknown> = {
      "handle:D": "D12",
      "handle:P": "P3",
      "handle:A": "A7",
      "handle:S": "S999",
      date: "2026-12-14",
      time: "09:15",
      int: 42,
      error_code: REPLY_ERROR_CODES[0],
    };
    const samples = Object.values(good);
    for (const [name, type] of Object.entries(REPLY_ARG_KEYS)) {
      const withArg = (value: unknown) => accepts({ ...answer, args: { [name]: value } });
      assert.ok(withArg(good[type]), `${name} accepts its ${type}`);
      for (const other of samples) {
        if (other === good[type]) continue;
        assert.equal(withArg(other), false, `${name} (${type}) refuses ${JSON.stringify(other)}`);
      }
    }
  });
});
