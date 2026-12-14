/* Plan 70c §9. Migration 011 and the AI conversation state against real PostgreSQL (npm run test:pg).
Skipped unless TEST_DATABASE_URL points at a local throwaway server (see harness.ts). Sections:
- the repository contract and concurrency, with the Drizzle repository as agentdesk_app;
- privileges, the template registry and the reply-descriptor function, locked against the app;
- last_reply written by direct SQL that bypasses zod (INSERT and UPDATE);
- 011 preflight: one tamper per fresh database; 011 is refused, nothing changes, G0 flags the same rows;
- ai_actions integrity: unchanged values, a simulated change that must roll back, and 200,000 rows. */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Client, type PoolClient } from "pg";
import { createDrizzleConversationsRepository } from "../../src/modules/ai/conversations.repository";
import { REPLY_TEMPLATES } from "../../src/modules/ai/reply-descriptor";
import { conversationContract } from "../helpers/conversation-contract";
import {
  createTemplateDatabase,
  createTestDatabase,
  IDS,
  readSql,
  testDatabaseUrl,
  type ScratchDatabase,
  type TemplateDatabase,
  type TestDatabase,
} from "./harness";

const URL_ = testDatabaseUrl();
const M011 = readSql("011-ai-assistant.sql");
const G0 = readSql("check-011-prerequisites.sql");
const NOW = new Date("2026-12-13T05:00:00.000Z");
const LAST_REPLY_CHECK = "ai_conversations_last_reply_check";
const TEMPLATE_KIND_FK = "ai_conversations_last_reply_template_kind_fkey";

type G0Row = { check_id: string; expected: string; actual: string; ok: boolean };

/* G0 runs three selects; Part B is the one with the check_id / ok columns. */
function manifestRows(result: unknown): G0Row[] {
  const results = (Array.isArray(result) ? result : [result]) as Array<{ fields: { name: string }[]; rows: G0Row[] }>;
  const partB = results.find((r) => r.fields?.some((f) => f.name === "check_id"));
  assert.ok(partB, "G0 returned the manifest");
  return partB.rows;
}
const failing = (rows: G0Row[]) => rows.filter((r) => !r.ok).map((r) => r.check_id).sort();

function preflightFailures(error: unknown): string[] {
  const message = (error as Error).message;
  const match = /^011 preflight failed: (.*)\. Nothing was changed\.$/.exec(message);
  assert.ok(match, `011 refused by its preflight (got: ${message})`);
  return match[1].split(", ").sort();
}

async function expectPgError(promise: Promise<unknown>, check: { code?: string; constraint?: string | string[] }, label: string) {
  try {
    await promise;
  } catch (error) {
    const e = error as { code?: string; constraint?: string };
    if (check.code) assert.equal(e.code, check.code, `${label}: error code`);
    if (check.constraint) {
      const allowed = Array.isArray(check.constraint) ? check.constraint : [check.constraint];
      assert.ok(allowed.includes(e.constraint ?? ""), `${label}: failed on ${e.constraint ?? e.code}, expected ${allowed.join(" or ")}`);
    }
    return;
  }
  assert.fail(`${label}: was accepted`);
}

describe("AI conversation state on PostgreSQL (plan 70c)", { skip: URL_ ? false : "set TEST_DATABASE_URL to a local throwaway server" }, () => {
  let pg: TestDatabase;
  before(async () => {
    pg = await createTestDatabase(URL_!);
  });
  after(async () => {
    await pg?.drop();
  });

  const repo = () => createDrizzleConversationsRepository(pg.db as never);
  const reset = () => pg.admin("truncate public.ai_requests, public.ai_conversations");
  const count = async (sqlText: string) => Number((await pg.admin(sqlText)).rows[0].n);

  describe("repository contract (Drizzle, as agentdesk_app)", () => {
    conversationContract(async () => {
      await reset();
      return {
        repo: repo(),
        profileA: IDS.users.reception,
        profileB: IDS.users.admin,
        requestCount: () => count("select count(*)::int as n from public.ai_requests"),
      };
    });
  });

  describe("concurrency and deletes", () => {
    it("parallel creates for one user and surface leave one row (25 rounds)", async () => {
      for (let round = 0; round < 25; round++) {
        await reset();
        const results = await Promise.all(
          Array.from({ length: 8 }, () => repo().create({ profileId: IDS.users.reception, role: "receptionist", surface: "staff", language: "en" }, NOW)),
        );
        assert.equal(results.length, 8);
        assert.equal(await count("select count(*)::int as n from public.ai_conversations"), 1);
      }
    });

    it("parallel conditional updates on one version: exactly one wins (25 rounds)", async () => {
      for (let round = 0; round < 25; round++) {
        await reset();
        const c = await repo().create({ profileId: IDS.users.reception, role: "receptionist", surface: "staff", language: "en" }, NOW);
        const results = await Promise.all(
          Array.from({ length: 8 }, () => repo().update(c.id, IDS.users.reception, 0, { step: "gathering", intent: "BOOK_APPOINTMENT" }, NOW)),
        );
        assert.equal(results.filter((r) => r.status === "updated").length, 1);
        assert.equal(results.filter((r) => r.status === "stale").length, 7);
        assert.equal(await count("select version as n from public.ai_conversations"), 1);
      }
    });

    it("ending a conversation keeps its metrics, with conversation_id set to null", async () => {
      await reset();
      const c = await repo().create({ profileId: IDS.users.reception, role: "receptionist", surface: "staff", language: "en" }, NOW);
      await repo().startRequest({ conversationId: c.id, profileId: IDS.users.reception, role: "receptionist", surface: "staff", clientMessageId: "33333333-3333-4333-8333-333333333333" }, NOW);
      assert.equal(await repo().end(c.id, IDS.users.reception), true);
      assert.equal(await count("select count(*)::int as n from public.ai_requests where conversation_id is null and profile_id is not null"), 1);
    });

    it("deleting a profile removes its conversations and nulls its metrics", async () => {
      await reset();
      const id = "c0000000-0000-4000-8000-0000000000c1";
      await pg.admin(`insert into public.users (id, email, password_hash) values ('${id}', 'gone@agentdesk.invalid', 'x');
        insert into public.profiles (id, full_name, role) values ('${id}', 'Gone', 'receptionist');`);
      const c = await repo().create({ profileId: id, role: "receptionist", surface: "staff", language: "hi" }, NOW);
      await repo().startRequest({ conversationId: c.id, profileId: id, role: "receptionist", surface: "staff", clientMessageId: "44444444-4444-4444-8444-444444444444" }, NOW);
      await pg.admin(`delete from public.profiles where id = '${id}'; delete from public.users where id = '${id}';`);
      assert.equal(await count("select count(*)::int as n from public.ai_conversations"), 0);
      assert.equal(await count("select count(*)::int as n from public.ai_requests where profile_id is null and conversation_id is null"), 1);
    });
  });

  describe("privileges, registry and function", () => {
    const ROLES = ["agentdesk_app", "anon", "authenticated", "service_role"];
    const PRIVS = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];

    it("the privilege matrix is exact, PUBLIC included", async () => {
      const expected: Record<string, string> = {
        "ai_conversations:agentdesk_app": "SELECT,INSERT,UPDATE,DELETE",
        "ai_requests:agentdesk_app": "SELECT,INSERT,UPDATE,DELETE",
        "ai_reply_templates:agentdesk_app": "SELECT",
      };
      for (const table of ["ai_conversations", "ai_requests", "ai_reply_templates"]) {
        for (const role of ROLES) {
          const { rows } = await pg.admin(
            `select string_agg(p, ',' order by o) as privs from unnest(array['${PRIVS.join("','")}']) with ordinality u(p, o)
             where has_table_privilege('${role}', 'public.${table}', p)`,
          );
          assert.equal(rows[0].privs ?? "", expected[`${table}:${role}`] ?? "", `${role} on ${table}`);
        }
        const { rows } = await pg.admin(
          `select count(*)::int as n from pg_class c, aclexplode(c.relacl) a where c.oid = 'public.${table}'::regclass and a.grantee = 0`,
        );
        assert.equal(rows[0].n, 0, `PUBLIC on ${table}`);
      }
      const fn = "public.ai_reply_descriptor_ok(jsonb)";
      for (const role of ROLES) {
        const { rows } = await pg.admin(`select has_function_privilege('${role}', '${fn}', 'execute') as ok`);
        assert.equal(rows[0].ok, role === "agentdesk_app", `${role} executes the function`);
      }
      const { rows } = await pg.admin(
        `select count(*)::int as n from pg_proc p, aclexplode(p.proacl) a where p.oid = '${fn}'::regprocedure and a.grantee = 0`,
      );
      assert.equal(rows[0].n, 0, "PUBLIC executes the function");
    });

    it("ai_actions grants are unchanged: the app still cannot delete cards", async () => {
      const { rows } = await pg.admin(`select has_table_privilege('agentdesk_app', 'public.ai_actions', 'DELETE') as ok`);
      assert.equal(rows[0].ok, false);
    });

    it("the app cannot change the registry or replace the function", async () => {
      const app = pg.appPool;
      await expectPgError(app.query(`insert into public.ai_reply_templates (key, kind) values ('answer.extra', 'answer')`), { code: "42501" }, "insert");
      await expectPgError(app.query(`update public.ai_reply_templates set kind = kind`), { code: "42501" }, "update");
      await expectPgError(app.query(`delete from public.ai_reply_templates`), { code: "42501" }, "delete");
      await expectPgError(
        app.query(`create or replace function public.ai_reply_descriptor_ok(d jsonb) returns boolean language sql immutable as 'select true'`),
        { code: "42501" },
        "replace function",
      );
    });

    it("registry rows equal REPLY_TEMPLATES, and every kind is its key's first segment", async () => {
      const { rows } = await pg.admin(`select key, kind, kind = split_part(key, '.', 1) as prefixed from public.ai_reply_templates order by key`);
      assert.deepEqual(Object.fromEntries(rows.map((r) => [r.key, r.kind])), REPLY_TEMPLATES);
      assert.ok(rows.every((r) => r.prefixed));
    });

    it("the owner cannot make a key and its kind diverge, or delete a key in use", async () => {
      await expectPgError(
        pg.admin(`begin; insert into public.ai_reply_templates (key, kind) values ('answer.x', 'question'); rollback;`),
        { constraint: "ai_reply_templates_key_kind_check" },
        "insert answer.x as question",
      );
      await expectPgError(
        pg.admin(`begin; update public.ai_reply_templates set kind = 'question' where key = 'answer.help'; rollback;`),
        { constraint: "ai_reply_templates_key_kind_check" },
        "update answer.help to question",
      );
      await expectPgError(
        pg.admin(`begin;
          insert into public.ai_conversations (profile_id, role, surface, language, expires_at, last_reply)
          values ('${IDS.users.admin2}', 'admin', 'staff', 'en', now() + interval '1 day', '{"v":1,"kind":"answer","template":"answer.help","language":"en"}');
          delete from public.ai_reply_templates where key = 'answer.help';
          rollback;`),
        { code: "23503", constraint: TEMPLATE_KIND_FK },
        "delete a key in use",
      );
    });

    it("the catalog shows a MATCH FULL composite FK and two stored generated columns", async () => {
      const { rows } = await pg.admin(`select confmatchtype::text as m, confdeltype::text as d, convalidated as v from pg_constraint where conname = '${TEMPLATE_KIND_FK}'`);
      assert.deepEqual(rows, [{ m: "f", d: "a", v: true }]);
      const gen = await pg.admin(
        `select attname, attgenerated::text as g from pg_attribute where attrelid = 'public.ai_conversations'::regclass
         and attname in ('last_reply_template', 'last_reply_kind') order by attname`,
      );
      assert.deepEqual(gen.rows, [
        { attname: "last_reply_kind", g: "s" },
        { attname: "last_reply_template", g: "s" },
      ]);
    });
  });

  describe("last_reply by direct SQL as agentdesk_app (zod bypassed)", () => {
    const BASE = { v: 1, kind: "answer", template: "answer.slots", language: "en" };
    const DRAFT = {
      v: 1,
      kind: "draft",
      template: "draft.book",
      language: "hinglish",
      args: { doctor: "D1", date: "2026-12-14", time: "10:30", errorCode: "tool_failed" },
      choices: ["D1", "S2"],
      draft: { action: "book", doctor: "D1", slot: "S1", patient: "P1", appointment: "A1" },
    };
    const VALID: Array<[string, unknown]> = [
      ["a minimal answer", BASE],
      ["a question with choices", { v: 1, kind: "question", template: "question.which_doctor", language: "hi", choices: ["D1", "D2"] }],
      ["a draft", DRAFT],
      ["an error with errorCode", { v: 1, kind: "error", template: "error.tool_failed", language: "en", args: { errorCode: "tool_failed" } }],
    ];

    const sensitive = ["दस बजे", "asha@example.com", "4b2a1c3e-0000-4000-8000-000000000000", "+919876543210", "9876543210", "<think>x</think>"];
    const set = (obj: any, path: string[], value: unknown) => {
      const copy = structuredClone(obj);
      let at = copy;
      for (const p of path.slice(0, -1)) at = at[p];
      at[path.at(-1)!] = value;
      return copy;
    };
    const positions = [["kind"], ["template"], ["language"], ["args", "doctor"], ["args", "date"], ["args", "time"], ["args", "errorCode"], ["choices", "0"], ["draft", "action"], ["draft", "doctor"], ["draft", "slot"], ["draft", "patient"], ["draft", "appointment"]];
    const without = (key: string) => {
      const copy: Record<string, unknown> = { ...BASE };
      delete copy[key];
      return copy;
    };

    const BAD: Array<[string, unknown, string | string[]]> = [
      ...["message", "text", "name", "draftToken", "patientName"].map((k): [string, unknown, string] => [`top-level ${k}`, { ...BASE, [k]: "Asha" }, LAST_REPLY_CHECK]),
      ...["v", "kind", "template", "language"].map((k): [string, unknown, string] => [`missing ${k}`, without(k), LAST_REPLY_CHECK]),
      ["an array root", [BASE], LAST_REPLY_CHECK],
      ["a string root", "Booked with Dr Rao", LAST_REPLY_CHECK],
      ["a number root", 1, LAST_REPLY_CHECK],
      ["v 2", { ...BASE, v: 2 }, LAST_REPLY_CHECK],
      ['v "1"', { ...BASE, v: "1" }, LAST_REPLY_CHECK],
      ["an unknown kind", { ...BASE, kind: "chat" }, LAST_REPLY_CHECK],
      ["an unknown language", { ...BASE, language: "fr" }, LAST_REPLY_CHECK],
      ["template booking.priya", { ...BASE, template: "booking.priya" }, [LAST_REPLY_CHECK, TEMPLATE_KIND_FK]],
      ["template Booking.Done", { ...BASE, template: "Booking.Done" }, LAST_REPLY_CHECK],
      ["a 200-character template", { ...BASE, template: `answer.${"a".repeat(193)}` }, LAST_REPLY_CHECK],
      ["an unregistered answer key", { ...BASE, template: "answer.priya" }, TEMPLATE_KIND_FK],
      ["answer with draft.book", { ...BASE, template: "draft.book" }, TEMPLATE_KIND_FK],
      ["question with answer.help", { ...BASE, kind: "question", template: "answer.help" }, TEMPLATE_KIND_FK],
      ["error with refused.medical", { ...BASE, kind: "error", template: "refused.medical" }, TEMPLATE_KIND_FK],
      ["draft kind without a draft", { ...BASE, kind: "draft", template: "draft.book" }, LAST_REPLY_CHECK],
      ["a draft under answer", { ...BASE, draft: { action: "book", doctor: "D1" } }, LAST_REPLY_CHECK],
      ...["priya", "phone", "note"].map((k): [string, unknown, string] => [`args.${k}`, { ...BASE, args: { [k]: "D1" } }, LAST_REPLY_CHECK]),
      ['args.date "Priya"', { ...BASE, args: { date: "Priya" } }, LAST_REPLY_CHECK],
      ['args.doctor "P1"', { ...BASE, args: { doctor: "P1" } }, LAST_REPLY_CHECK],
      ["args.count 1000", { ...BASE, args: { count: 1000 } }, LAST_REPLY_CHECK],
      ["args.count 1.5", { ...BASE, args: { count: 1.5 } }, LAST_REPLY_CHECK],
      ['args.count "5"', { ...BASE, args: { count: "5" } }, LAST_REPLY_CHECK],
      ["args.date as an object", { ...BASE, args: { date: { d: "2026-12-14" } } }, LAST_REPLY_CHECK],
      ["args.date as an array", { ...BASE, args: { date: ["2026-12-14"] } }, LAST_REPLY_CHECK],
      ["args not an object", { ...BASE, args: ["D1"] }, LAST_REPLY_CHECK],
      ["9 args", { ...BASE, args: { doctor: "D1", newDoctor: "D2", patient: "P1", appointment: "A1", slot: "S1", date: "2026-12-14", fromDate: "2026-12-14", toDate: "2026-12-15", newDate: "2026-12-16" } }, LAST_REPLY_CHECK],
      ["a name as a choice", { ...BASE, choices: ["Asha Verma"] }, LAST_REPLY_CHECK],
      ["an object as a choice", { ...BASE, choices: [{ id: "D1" }] }, LAST_REPLY_CHECK],
      ["11 choices", { ...BASE, choices: Array.from({ length: 11 }, (_, i) => `D${i + 1}`) }, LAST_REPLY_CHECK],
      ["choices not an array", { ...BASE, choices: "D1" }, LAST_REPLY_CHECK],
      ["draft.patientName", set(DRAFT, ["draft", "patientName"], "Asha"), LAST_REPLY_CHECK],
      ["draft.note", set(DRAFT, ["draft", "note"], "x"), LAST_REPLY_CHECK],
      ['draft.action "delete"', set(DRAFT, ["draft", "action"], "delete"), LAST_REPLY_CHECK],
      ["draft without doctor", { ...DRAFT, draft: { action: "book", slot: "S1" } }, LAST_REPLY_CHECK],
      ['draft.slot "D1"', set(DRAFT, ["draft", "slot"], "D1"), LAST_REPLY_CHECK],
      ...sensitive.flatMap((value) =>
        positions.map((path): [string, unknown, string | string[]] => [`${JSON.stringify(value)} in ${path.join(".")}`, set(DRAFT, path, value), [LAST_REPLY_CHECK, TEMPLATE_KIND_FK]]),
      ),
      ["a payload over 2 KB", { ...BASE, notes: "x".repeat(3000) }, LAST_REPLY_CHECK],
    ];

    const withClient = async (fn: (c: PoolClient) => Promise<void>) => {
      const client = await pg.appPool.connect();
      try {
        await client.query("begin");
        await fn(client);
      } finally {
        await client.query("rollback").catch(() => undefined);
        client.release();
      }
    };
    const insert = (c: PoolClient, reply: unknown) =>
      c.query(
        `insert into public.ai_conversations (profile_id, role, surface, language, expires_at, last_reply)
         values ($1, 'receptionist', 'staff', 'en', now() + interval '1 day', $2::jsonb) returning id`,
        [IDS.users.reception, JSON.stringify(reply)],
      );

    before(reset);

    it("accepts the valid shapes on INSERT and UPDATE", async () => {
      for (const [label, reply] of VALID) {
        await withClient(async (c) => {
          const { rows } = await insert(c, reply).catch((e) => assert.fail(`${label}: ${e.message}`));
          await c.query(`update public.ai_conversations set last_reply = $1::jsonb where id = $2`, [JSON.stringify(reply), rows[0].id]);
        });
      }
    });

    it(`refuses ${BAD.length} prohibited payloads on INSERT`, async () => {
      for (const [label, reply, constraint] of BAD) {
        await withClient((c) => expectPgError(insert(c, reply), { constraint }, `INSERT ${label}`));
      }
    });

    it(`refuses the same ${BAD.length} payloads on UPDATE of a valid row`, async () => {
      for (const [label, reply, constraint] of BAD) {
        await withClient(async (c) => {
          const { rows } = await insert(c, BASE);
          await expectPgError(
            c.query(`update public.ai_conversations set last_reply = $1::jsonb where id = $2`, [JSON.stringify(reply), rows[0].id]),
            { constraint },
            `UPDATE ${label}`,
          );
        });
      }
    });

    it("refuses a kind that no longer matches the template, however the row is updated", async () => {
      const question = { v: 1, kind: "question", template: "question.which_doctor", language: "en" };
      const updates: Array<[string, string]> = [
        ["kind only", `last_reply = last_reply || '{"kind":"answer"}'::jsonb`],
        ["template only", `last_reply = last_reply || '{"template":"answer.help"}'::jsonb`],
        ["jsonb_set on kind", `last_reply = jsonb_set(last_reply, '{kind}', '"answer"')`],
      ];
      for (const [label, assignment] of updates) {
        await withClient(async (c) => {
          const { rows } = await insert(c, question);
          await expectPgError(c.query(`update public.ai_conversations set ${assignment} where id = $1`, [rows[0].id]), { constraint: TEMPLATE_KIND_FK }, label);
        });
      }
    });
  });

  describe("011 preflight: one tamper per fresh database", () => {
    let t010: TemplateDatabase;
    let t009: TemplateDatabase;
    before(async () => {
      t010 = await createTemplateDatabase(URL_!, "011", "t010");
      t009 = await createTemplateDatabase(URL_!, "010", "t009");
    });
    after(async () => {
      await t010?.drop();
      await t009?.drop();
    });

    const g0 = async (db: ScratchDatabase) => manifestRows(await db.admin(G0));
    const state = async (db: ScratchDatabase) =>
      (
        await db.admin(`select to_regclass('public.ai_conversations') is not null as conversations,
          to_regclass('public.ai_requests') is not null as requests,
          to_regclass('public.ai_reply_templates') is not null as templates,
          (select attnotnull from pg_attribute where attrelid = 'public.ai_actions'::regclass and attname = 'user_input') as user_input_not_null,
          (select count(*)::int from pg_attribute where attrelid = 'public.ai_actions'::regclass and attnum > 0 and not attisdropped
             and attname in ('decided_by', 'decided_at', 'decision_note', 'draft_token_hash')) as new_columns`)
      ).rows[0];

    it("on 000–010 the manifest is all ok, 011 applies, and the CHECK counts match", async () => {
      const db = await t010.fresh();
      try {
        const rows = await g0(db);
        assert.equal(rows.length, 166);
        assert.deepEqual(failing(rows), []);
        const counts = await db.admin(
          `select c.relname, count(*)::int as n from pg_constraint k join pg_class c on c.oid = k.conrelid
           where k.contype = 'c' and c.relname in ('appointment_change_requests', 'change_request_events', 'ai_actions') group by c.relname order by c.relname`,
        );
        assert.deepEqual(counts.rows, [
          { relname: "ai_actions", n: 1 },
          { relname: "appointment_change_requests", n: 11 },
          { relname: "change_request_events", n: 2 },
        ]);
        await db.admin(M011);
        const after011 = await db.admin(
          `select c.relname, count(*)::int as n from pg_constraint k join pg_class c on c.oid = k.conrelid
           where k.contype = 'c' and c.relname in ('ai_actions', 'ai_conversations', 'ai_requests', 'ai_reply_templates') group by c.relname order by c.relname`,
        );
        assert.deepEqual(after011.rows, [
          /* 1 + ai_actions_decided_check + ai_actions_decision_note_length_check (the token hash is a unique). */
          { relname: "ai_actions", n: 3 },
          { relname: "ai_conversations", n: 7 },
          { relname: "ai_reply_templates", n: 1 },
          { relname: "ai_requests", n: 5 },
        ]);
        assert.deepEqual(failing(await g0(db)), [], "G0 after 011: all ok, 011 objects present");
      } finally {
        await db.drop();
      }
    });

    type Case = { label: string; tamper: string; expect: string[]; from?: "t009"; preCreated?: boolean };
    const ACR = "public.appointment_change_requests";
    const CASES: Case[] = [
      { label: "enum: action_type reassign renamed", tamper: `alter type public.action_type rename value 'reassign' to 'reassign_x'`, expect: ["enum:action_type:reassign"] },
      { label: "enum: notification value renamed", tamper: `alter type public.notification_type rename value 'proposal_withdrawn' to 'proposal_gone'`, expect: ["enum:notification_type:proposal_withdrawn"] },
      { label: "enum: change_request_status withdrawn → cancelled", tamper: `alter type public.change_request_status rename value 'withdrawn' to 'cancelled'`, expect: ["check_def:change_requests_decided_check", "labels:change_request_status"] },
      { label: "column: wrong type", tamper: `alter table ${ACR} alter column confirmation_method type varchar(20)`, expect: ["check_def:change_requests_response_check", "column:appointment_change_requests.confirmation_method"] },
      { label: "column: NOT NULL dropped", tamper: `alter table ${ACR} alter column reason drop not null`, expect: ["column:appointment_change_requests.reason"] },
      { label: "column: default changed", tamper: `alter table ${ACR} alter column status set default 'under_review'`, expect: ["column:appointment_change_requests.status"] },
      { label: "column: dropped", tamper: `alter table public.change_request_events drop column note`, expect: ["check_count:change_request_events", "check_def:change_request_events_note_length_check", "column:change_request_events.note", "column_count:change_request_events"] },
      { label: "column: extra column", tamper: `alter table ${ACR} add column extra text`, expect: ["column_count:appointment_change_requests"] },
      { label: "check: dropped", tamper: `alter table ${ACR} drop constraint change_requests_review_check`, expect: ["check_count:appointment_change_requests", "check_def:change_requests_review_check"] },
      {
        label: "check: same name, different definition",
        tamper: `alter table ${ACR} drop constraint change_requests_reason_length_check;
          alter table ${ACR} add constraint change_requests_reason_length_check check (char_length(reason) between 1 and 1000)`,
        expect: ["check_def:change_requests_reason_length_check"],
      },
      {
        label: "check: NOT VALID",
        tamper: `alter table ${ACR} drop constraint change_requests_review_check;
          alter table ${ACR} add constraint change_requests_review_check check (num_nulls(reviewer_id, review_started_at) in (0, 2)) not valid`,
        expect: ["check_def:change_requests_review_check"],
      },
      { label: "check: an extra CHECK", tamper: `alter table public.change_request_events add constraint extra_check check (true)`, expect: ["check_count:change_request_events"] },
      {
        label: "check: doctor_unavailability definition changed",
        tamper: `alter table public.doctor_unavailability drop constraint doctor_unavailability_note_length_check;
          alter table public.doctor_unavailability add constraint doctor_unavailability_note_length_check check (decision_note is null or char_length(decision_note) <= 5000)`,
        expect: ["check_def:doctor_unavailability_note_length_check"],
      },
      { label: "fk: dropped", tamper: `alter table ${ACR} drop constraint appointment_change_requests_doctor_id_fkey`, expect: ["fk:appointment_change_requests.doctor_id"] },
      {
        label: "fk: cascade instead of restrict",
        tamper: `alter table ${ACR} drop constraint appointment_change_requests_appointment_id_fkey;
          alter table ${ACR} add constraint appointment_change_requests_appointment_id_fkey foreign key (appointment_id) references public.appointments (id) on delete cascade`,
        expect: ["fk:appointment_change_requests.appointment_id"],
      },
      {
        label: "fk: wrong table",
        tamper: `alter table public.notifications drop constraint notifications_related_absence_id_fkey;
          alter table public.notifications add constraint notifications_related_absence_id_fkey foreign key (related_absence_id) references ${ACR} (id)`,
        expect: ["fk:notifications.related_absence_id"],
      },
      { label: "index: one_open_change_request not unique", tamper: `drop index public.one_open_change_request; create index one_open_change_request on ${ACR} (appointment_id) where status in ('pending', 'under_review', 'awaiting_patient_confirmation')`, expect: ["index:one_open_change_request"] },
      { label: "index: one_open_change_request with approved", tamper: `drop index public.one_open_change_request; create unique index one_open_change_request on ${ACR} (appointment_id) where status in ('pending', 'under_review', 'awaiting_patient_confirmation', 'approved')`, expect: ["index:one_open_change_request"] },
      { label: "index: change_request_slot_hold columns reordered", tamper: `drop index public.change_request_slot_hold; create unique index change_request_slot_hold on ${ACR} (proposed_date, proposed_doctor_id, proposed_start_time) where status = 'awaiting_patient_confirmation'`, expect: ["index:change_request_slot_hold"] },
      { label: "index: secondary index dropped", tamper: `drop index public.idx_change_requests_status_created`, expect: ["index:idx_change_requests_status_created"] },
      { label: "rls: disabled", tamper: `alter table ${ACR} disable row level security`, expect: ["rls:appointment_change_requests"] },
      { label: "rls: forced", tamper: `alter table ${ACR} force row level security`, expect: ["rls:appointment_change_requests"] },
      { label: "policy: dropped", tamper: `drop policy change_request_events_app_select on public.change_request_events`, expect: ["policy:change_request_events_app_select", "policy_count:change_request_events"] },
      { label: "policy: extra", tamper: `create policy extra on public.change_request_events for delete to agentdesk_app using (true)`, expect: ["policy_count:change_request_events"] },
      {
        label: "policy: to public",
        tamper: `drop policy change_request_events_app_select on public.change_request_events;
          create policy change_request_events_app_select on public.change_request_events for select to public using (true)`,
        expect: ["policy:change_request_events_app_select"],
      },
      {
        label: "policy: using (false)",
        tamper: `drop policy appointment_change_requests_app_select on ${ACR};
          create policy appointment_change_requests_app_select on ${ACR} for select to agentdesk_app using (false)`,
        expect: ["policy:appointment_change_requests_app_select"],
      },
      { label: "privileges: app given DELETE", tamper: `grant delete on ${ACR} to agentdesk_app`, expect: ["privileges:appointment_change_requests:agentdesk_app"] },
      { label: "privileges: app loses UPDATE", tamper: `revoke update on ${ACR} from agentdesk_app`, expect: ["privileges:appointment_change_requests:agentdesk_app"] },
      { label: "privileges: anon given SELECT", tamper: `grant select on public.change_request_events to anon`, expect: ["privileges:change_request_events:anon"] },
      { label: "privileges: PUBLIC given SELECT", tamper: `grant select on ${ACR} to public`, /* Every role holds what PUBLIC holds, so the three Supabase roles are flagged too. */
        expect: ["privileges:appointment_change_requests:PUBLIC", "privileges:appointment_change_requests:anon", "privileges:appointment_change_requests:authenticated", "privileges:appointment_change_requests:service_role"] },
      { label: "ai_actions: ai_summary nullable", tamper: `alter table public.ai_actions alter column ai_summary drop not null`, expect: ["column:ai_actions.ai_summary"] },
      { label: "ai_actions: booking check dropped", tamper: `alter table public.ai_actions drop constraint ai_actions_booking_actions_only`, expect: ["check_def:ai_actions_booking_actions_only"] },
      {
        label: "ai_actions: booking check changed",
        tamper: `alter table public.ai_actions drop constraint ai_actions_booking_actions_only;
          alter table public.ai_actions add constraint ai_actions_booking_actions_only check (action_type in ('book', 'reschedule', 'cancel', 'reassign'))`,
        expect: ["check_def:ai_actions_booking_actions_only"],
      },
      { label: "ai_actions: draft_token_hash of the wrong type", tamper: `alter table public.ai_actions add column draft_token_hash integer`, expect: ["m011:all_or_nothing", "m011:column:ai_actions.draft_token_hash"] },
      { label: "011: ai_conversations pre-created with a wrong column", tamper: `create table public.ai_conversations (id uuid primary key, last_reply text)`, expect: ["m011:all_or_nothing"], preCreated: true },
      { label: "missing 010: only 000–009 applied", tamper: "select 1", expect: [], from: "t009" },
    ];

    for (const c of CASES) {
      it(`${c.label}: 011 refused, nothing changed, G0 flags the same rows`, async () => {
        const db = await (c.from === "t009" ? t009 : t010).fresh();
        try {
          await db.admin(c.tamper);
          let refused: string[] = [];
          await assert.rejects(db.admin(M011), (error) => {
            refused = preflightFailures(error);
            return true;
          });
          const flagged = failing(await g0(db));
          assert.deepEqual(refused, flagged, "011 and G0 name the same failing rows");
          if (c.from === "t009") {
            /* Every 010 object is missing; nothing from 009 or earlier is flagged. */
            for (const id of ["table:appointment_change_requests", "table:change_request_events", "labels:change_request_status", "column:doctor_unavailability.kind"]) {
              assert.ok(flagged.includes(id), id);
            }
            for (const t of ["profiles", "patients", "doctors", "appointments", "doctor_unavailability", "notifications", "action_history", "ai_actions", "patient_favourite_doctors"]) {
              assert.ok(!flagged.includes(`table:${t}`), `table:${t} is fine`);
            }
            assert.ok(!flagged.some((id) => id.startsWith("m011:")), "no 011 object present");
          } else {
            assert.deepEqual(flagged, [...c.expect].sort());
          }
          const s = await state(db);
          assert.equal(s.conversations, !!c.preCreated, "ai_conversations");
          assert.equal(s.requests, false, "ai_requests");
          assert.equal(s.templates, false, "ai_reply_templates");
          assert.equal(s.user_input_not_null, true, "ai_actions.user_input still NOT NULL");
          assert.equal(s.new_columns, c.label.includes("draft_token_hash") ? 1 : 0, "no new ai_actions column");
        } finally {
          await db.drop();
        }
      });
    }

    it("role: agentdesk_app renamed (in a transaction that is always rolled back)", async () => {
      const db = await t010.fresh();
      const client = new Client({ connectionString: db.connectionString });
      await client.connect();
      try {
        await client.query("begin");
        await client.query("alter role agentdesk_app rename to agentdesk_app_renamed");
        await client.query("savepoint before_011");
        const body = M011.replace(/^begin;$/m, "").replace(/^commit;$/m, "");
        let refused: string[] = [];
        await assert.rejects(client.query(body), (error) => {
          refused = preflightFailures(error);
          return true;
        });
        await client.query("rollback to savepoint before_011");
        const flagged = failing(manifestRows(await client.query(G0)));
        assert.deepEqual(refused, flagged);
        assert.ok(flagged.includes("role:agentdesk_app"));
        assert.ok(flagged.every((id) => /^(role|privileges|policy):/.test(id)), `only role, privilege and policy rows: ${flagged.join(", ")}`);
        const { rows } = await client.query(`select to_regclass('public.ai_conversations') is null as absent`);
        assert.equal(rows[0].absent, true);
      } finally {
        await client.query("rollback").catch(() => undefined);
        await client.end();
        await db.drop();
      }
      const { rows } = await pg.admin(`select count(*)::int as n from pg_roles where rolname = 'agentdesk_app'`);
      assert.equal(rows[0].n, 1, "the role is back under its own name");
    });
  });

  describe("ai_actions integrity", () => {
    let t010: TemplateDatabase;
    before(async () => {
      t010 = await createTemplateDatabase(URL_!, "011", "int");
    });
    after(async () => {
      await t010?.drop();
    });

    const seedActions = (n: number) => `
      insert into public.ai_actions (action_type, status, requested_by, payload, ai_summary, user_input, expires_at)
      select 'book', (array['pending', 'approved', 'rejected', 'expired']::public.action_status[])[1 + i % 4],
        '${IDS.users.reception}', jsonb_build_object('i', i),
        (array['Asha ko kal 10 baje Dr Rao ke saath book karo', 'आशा का कल सुबह दस बजे डॉक्टर राव के साथ अपॉइंटमेंट', 'Book Asha with Dr Rao tomorrow 10am', 'Bina का appointment cancel करो'])[1 + i % 4] || ' #' || i,
        (array['kal Dr Rao ke saath', 'कल डॉक्टर राव', 'tomorrow', 'cancel करो'])[1 + i % 4],
        now() + interval '30 minutes'
      from generate_series(1, ${n}) i`;
    const snapshot = `select id, user_input, ai_summary, status::text, action_type::text, payload::text from public.ai_actions order by id`;

    it("seeded Hindi and Hinglish rows with every status are identical after 011", async () => {
      const db = await t010.fresh();
      try {
        await db.admin(seedActions(40));
        const before011 = (await db.admin(snapshot)).rows;
        await db.admin(M011);
        assert.deepEqual((await db.admin(snapshot)).rows, before011);
      } finally {
        await db.drop();
      }
    });

    it("a simulated change before the self-check raises with ids only, and everything rolls back", async () => {
      const db = await t010.fresh();
      try {
        await db.admin(seedActions(8));
        const target = (await db.admin(`select id from public.ai_actions order by id limit 1`)).rows[0].id as string;
        const marker = "-- 8. Self-check";
        assert.equal(M011.split(marker).length, 2);
        const tampered = M011.replace(marker, `update public.ai_actions set ai_summary = ai_summary || 'x' where id = '${target}';\n${marker}`);
        await assert.rejects(db.admin(tampered), (error: Error) => {
          assert.equal(error.message, `011 check: 1 ai_actions row(s) changed: ${target}`);
          return true;
        });
        const after = (await db.admin(`select count(*)::int as n from public.ai_actions where ai_summary like '%x'`)).rows[0].n;
        assert.equal(after, 0, "the update was rolled back");
        assert.equal((await db.admin(`select to_regclass('public.ai_conversations') is null as absent`)).rows[0].absent, true);
      } finally {
        await db.drop();
      }
    });

    it("200,000 rows finish inside the statement timeout", async (t) => {
      const db = await t010.fresh();
      try {
        await db.admin(seedActions(200_000));
        const started = Date.now();
        await db.admin(M011);
        const ms = Date.now() - started;
        t.diagnostic(`011 on 200,000 ai_actions rows took ${ms} ms`);
        assert.ok(ms < 60_000);
        assert.equal((await db.admin(`select count(*)::int as n from public.ai_actions`)).rows[0].n, 200_000);
      } finally {
        await db.drop();
      }
    });
  });
});
