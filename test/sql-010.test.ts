/* Plan 55 (revision 2): what sql/010-appointment-change-requests.sql must (and must not) do. It reads
the SQL text only; nothing runs against a database. The staging catalog check happens after you run it. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import * as models from "../src/models";

const raw = readFileSync(path.join(__dirname, "..", "sql", "010-appointment-change-requests.sql"), "utf8");
/* The SQL without "--" comments, so the undo notes and the check queries never count as statements. */
const code = raw
  .split("\n")
  .map((line) => line.replace(/--.*$/, ""))
  .join("\n");
const flat = code.replace(/\s+/g, " ").toLowerCase();
const REQUESTS = "public.appointment_change_requests";
const EVENTS = "public.change_request_events";

function grantsOn(table: string) {
  const escaped = table.replace(".", "\\.");
  return [...flat.matchAll(new RegExp(`grant ([^;]*?) on (?:table )?${escaped} to ([a-z_]+);`, "g"))].map((g) => [g[1], g[2]]);
}

function policiesOn(table: string) {
  const escaped = table.replace(".", "\\.");
  return [...flat.matchAll(new RegExp(`create policy (\\w+) on ${escaped} for (\\w+) to ([a-z_, ]+?) (using|with check)`, "g"))].map((p) => [
    p[1]!,
    p[2]!,
    p[3]!,
  ]);
}

function indexesMatchModel(table: PgTable, sqlTable: string) {
  for (const i of getTableConfig(table).indexes) {
    const kind = i.config.unique ? "create unique index" : "create index";
    assert.ok(flat.includes(`${kind} if not exists ${i.config.name} on ${sqlTable}`), String(i.config.name));
  }
}

describe("sql/010 doctor absences and appointment change requests", () => {
  it("is one transaction that stops if 009 hasn't run", () => {
    assert.equal((flat.match(/\bbegin;/g) ?? []).length, 1);
    assert.equal((flat.match(/\bcommit;/g) ?? []).length, 1);
    assert.match(flat, /raise exception '010 needs 009 first/);
    assert.ok(flat.indexOf("begin;") < flat.indexOf("010 needs 009 first"));
  });

  it("only adds: no drop, delete, truncate, rename, column change or update of existing data", () => {
    assert.doesNotMatch(flat, /\bdrop\s+(table|type|policy|index|constraint|column)\b/);
    assert.doesNotMatch(flat, /\bdelete\s+from\b/);
    assert.doesNotMatch(flat, /(^|;)\s*truncate\b/);
    assert.doesNotMatch(flat, /\brename\b/);
    assert.doesNotMatch(flat, /\bupdate\s+public\./);
    assert.doesNotMatch(flat, /alter column/);
  });

  it("adds exactly the seven model enum values, guarded, and never casts to them in the same file", () => {
    const added = [...flat.matchAll(/alter type public\.(\w+) add value if not exists '(\w+)';/g)].map((m) => `${m[1]}:${m[2]}`);
    assert.deepEqual(added, [
      "action_type:reassign",
      "notification_type:change_request",
      "notification_type:change_request_decided",
      "notification_type:confirmation_needed",
      "notification_type:patient_responded",
      "notification_type:reassigned",
      "notification_type:proposal_withdrawn",
    ]);
    for (const v of added) {
      const [type, value] = v.split(":") as [string, string];
      const values: readonly string[] = type === "action_type" ? models.actionType.enumValues : models.notificationType.enumValues;
      assert.ok(values.includes(value), v);
    }
    // A value added in this transaction can't be used yet: no ::action_type / ::notification_type casts.
    assert.doesNotMatch(flat, /::\s*(public\.)?(action_type|notification_type)\b/);
  });

  it("creates the four new types with the model's values, each guarded by pg_type", () => {
    const types: Array<[string, readonly string[]]> = [
      ["change_request_kind", models.changeRequestKind.enumValues],
      ["change_request_status", models.changeRequestStatus.enumValues],
      ["absence_kind", models.absenceKind.enumValues],
      ["absence_status", models.absenceStatus.enumValues],
    ];
    for (const [name, values] of types) {
      const list = values.map((v) => `'${v}'`).join(", ");
      assert.ok(flat.includes(`create type public.${name} as enum (${list});`), name);
      assert.ok(flat.includes(`typname = '${name}'`), `${name} is guarded`);
    }
  });

  it("extends doctor_unavailability so existing rows read as approved whole-day leave", () => {
    for (const col of [
      "add column if not exists start_time time,",
      "add column if not exists end_time time,",
      "add column if not exists kind public.absence_kind not null default 'leave',",
      "add column if not exists status public.absence_status not null default 'approved',",
      "add column if not exists requested_by uuid,",
      "add column if not exists decided_by uuid,",
      "add column if not exists decided_at timestamptz,",
      "add column if not exists decision_note text;",
    ]) {
      assert.ok(flat.includes(col), col);
    }
    for (const c of getTableConfig(models.doctorUnavailability).checks) {
      if (c.name === "doctor_unavailability_date_order_check") continue; // from 001
      assert.ok(flat.includes(`add constraint ${c.name} check (`), c.name);
      assert.ok(flat.includes(`conname = '${c.name}'`), `${c.name} is guarded`);
    }
    assert.match(flat, /create index if not exists idx_unavailability_doctor_status_dates on public\.doctor_unavailability \(doctor_id, status, start_date, end_date\);/);
    assert.match(flat, /010 check: an existing day off no longer reads as approved whole-day leave/);
  });

  it("creates appointment_change_requests matching the Drizzle model", () => {
    assert.match(flat, /create table if not exists public\.appointment_change_requests/);
    for (const col of [
      "id uuid primary key default gen_random_uuid()",
      "appointment_id uuid not null references public.appointments (id) on delete restrict",
      "doctor_id uuid not null references public.doctors (id) on delete restrict",
      "requested_by uuid not null references public.profiles (id)",
      "absence_id uuid references public.doctor_unavailability (id)",
      "kind public.change_request_kind not null",
      "is_emergency boolean not null default false",
      "reason text not null",
      "status public.change_request_status not null default 'pending'",
      "reviewer_id uuid references public.profiles (id)",
      "proposed_doctor_id uuid references public.doctors (id)",
      "proposed_by uuid references public.profiles (id)",
      "patient_response_by uuid references public.profiles (id)",
      "confirmation_method text,",
      "decided_by uuid references public.profiles (id)",
      "result_appointment_id uuid references public.appointments (id)",
      "created_at timestamptz not null default now()",
      "updated_at timestamptz not null default now()",
    ]) {
      assert.ok(flat.includes(col), col);
    }
    for (const c of getTableConfig(models.appointmentChangeRequests).checks) assert.ok(flat.includes(`constraint ${c.name} check (`), c.name);
    indexesMatchModel(models.appointmentChangeRequests, REQUESTS);
  });

  it("guards duplicates and holds with the two partial unique indexes", () => {
    assert.match(
      flat,
      /create unique index if not exists one_open_change_request on public\.appointment_change_requests \(appointment_id\) where status in \('pending', 'under_review', 'awaiting_patient_confirmation'\);/,
    );
    assert.match(
      flat,
      /create unique index if not exists change_request_slot_hold on public\.appointment_change_requests \(proposed_doctor_id, proposed_date, proposed_start_time\) where status = 'awaiting_patient_confirmation';/,
    );
  });

  it("creates the insert-only change_request_events table matching the model", () => {
    assert.match(flat, /create table if not exists public\.change_request_events/);
    for (const col of [
      "change_request_id uuid references public.appointment_change_requests (id)",
      "absence_id uuid references public.doctor_unavailability (id)",
      "actor_id uuid not null references public.profiles (id)",
      "actor_role public.user_role not null",
      "to_status text not null",
      "details jsonb",
    ]) {
      assert.ok(flat.includes(col), col);
    }
    for (const c of getTableConfig(models.changeRequestEvents).checks) assert.ok(flat.includes(`constraint ${c.name} check (`), c.name);
    indexesMatchModel(models.changeRequestEvents, EVENTS);
  });

  it("adds the three nullable link columns as plain columns, with the history link unique", () => {
    assert.match(flat, /alter table public\.notifications add column if not exists related_change_request_id uuid, add column if not exists related_absence_id uuid;/);
    assert.match(flat, /alter table public\.action_history add column if not exists change_request_id uuid;/);
    assert.match(flat, /create index if not exists idx_notifications_change_request on public\.notifications \(related_change_request_id\);/);
    assert.match(flat, /create index if not exists idx_notifications_absence on public\.notifications \(related_absence_id\);/);
    assert.match(flat, /add constraint action_history_change_request_id_unique unique \(change_request_id\);/);
    assert.ok(flat.includes("conname = 'action_history_change_request_id_unique'"), "the constraint is guarded");
    assert.doesNotMatch(flat, /(related_change_request_id|related_absence_id|change_request_id) uuid not null/);
  });

  it("never puts REFERENCES inside ADD COLUMN IF NOT EXISTS (a second run must not depend on version-specific skipping)", () => {
    assert.doesNotMatch(flat, /add column if not exists [a-z_]+ [^,;]*\breferences\b/);
  });

  it("adds the five link foreign keys by name, each guarded by pg_constraint", () => {
    const fks: Array<[string, string, string, string]> = [
      ["doctor_unavailability", "doctor_unavailability_requested_by_fkey", "requested_by", "public.profiles (id)"],
      ["doctor_unavailability", "doctor_unavailability_decided_by_fkey", "decided_by", "public.profiles (id)"],
      ["notifications", "notifications_related_change_request_id_fkey", "related_change_request_id", "public.appointment_change_requests (id)"],
      ["notifications", "notifications_related_absence_id_fkey", "related_absence_id", "public.doctor_unavailability (id)"],
      ["action_history", "action_history_change_request_id_fkey", "change_request_id", "public.appointment_change_requests (id)"],
    ];
    for (const [table, name, column, target] of fks) {
      assert.ok(
        flat.includes(`alter table public.${table} add constraint ${name} foreign key (${column}) references ${target};`),
        name,
      );
      assert.ok(flat.includes(`conname = '${name}' and conrelid = 'public.${table}'::regclass`), `${name} is guarded`);
      assert.ok(flat.includes(`'${table}:${name}:f'`), `${name} is in the self-check`);
    }
  });

  it("turns RLS on for both new tables without forcing it, and revokes everything from client roles", () => {
    for (const t of [REQUESTS, EVENTS]) {
      assert.ok(flat.includes(`alter table ${t} enable row level security;`), t);
      assert.ok(flat.includes(`revoke all on table ${t} from public, anon, authenticated, service_role;`), t);
    }
    assert.doesNotMatch(flat, /disable row level security|force row level security/);
    assert.doesNotMatch(flat, /grant [^;]* to (public|anon|authenticated|service_role)\b/);
  });

  it("grants agentdesk_app select/insert/update on requests and select/insert on events (no delete anywhere)", () => {
    assert.deepEqual(grantsOn(REQUESTS), [["select, insert, update", "agentdesk_app"]]);
    assert.deepEqual(grantsOn(EVENTS), [["select, insert", "agentdesk_app"]]);
  });

  it("creates exactly the five policies, all TO agentdesk_app only, each guarded by a pg_policies check", () => {
    const policies = [...policiesOn(REQUESTS), ...policiesOn(EVENTS)];
    assert.deepEqual(policies, [
      ["appointment_change_requests_app_select", "select", "agentdesk_app"],
      ["appointment_change_requests_app_insert", "insert", "agentdesk_app"],
      ["appointment_change_requests_app_update", "update", "agentdesk_app"],
      ["change_request_events_app_select", "select", "agentdesk_app"],
      ["change_request_events_app_insert", "insert", "agentdesk_app"],
    ]);
    for (const p of policies) assert.ok(flat.includes(`policyname = '${p[0]}'`), p[0]);
  });

  it("fails fast on locks and long statements, right after begin", () => {
    const begin = flat.indexOf("begin;");
    const lock = flat.indexOf("set local lock_timeout = '5s';");
    const stmt = flat.indexOf("set local statement_timeout = '60s';");
    assert.ok(begin >= 0 && lock > begin && stmt > lock);
    assert.ok(stmt < flat.indexOf("alter type"), "before the first change");
  });

  it("runs a preflight before any change: earlier-draft labels, block_day, and the first-run flag", () => {
    const preflight = flat.indexOf("010 preflight: an earlier draft of 010 was run (type %");
    assert.ok(preflight > 0 && preflight < flat.indexOf("alter type"), "preflight comes before the first change");
    assert.match(flat, /010 preflight: an earlier draft of 010 was run \(appointment_change_requests\.block_day exists\)/);
    assert.match(flat, /create temp table m010_state \(first_run boolean not null, legacy_rows bigint not null\) on commit drop;/);
    for (const [name, values] of [
      ["change_request_kind", models.changeRequestKind.enumValues],
      ["change_request_status", models.changeRequestStatus.enumValues],
      ["absence_kind", models.absenceKind.enumValues],
      ["absence_status", models.absenceStatus.enumValues],
    ] as const) {
      // The same exact-label list is used by the preflight and by the self-check.
      const spec = `'${name}:${values.join(",")}'`;
      assert.equal(flat.split(spec).length - 1, 2, spec);
    }
  });

  it("checks existing days off only on the first run, including that none were added or lost", () => {
    assert.match(flat, /select m\.first_run, m\.legacy_rows into v_first_run, v_legacy_rows from m010_state m; if v_first_run then/);
    assert.match(flat, /010 check: the number of days off changed during the migration/);
    assert.match(flat, /010 check: an existing day off no longer reads as approved whole-day leave/);
  });

  it("self-checks every new column's type, nullability and default", () => {
    for (const spec of [
      "doctor_unavailability.start_time:time:yes:-",
      "doctor_unavailability.end_time:time:yes:-",
      "doctor_unavailability.kind:absence_kind:no:''leave''",
      "doctor_unavailability.status:absence_status:no:''approved''",
      "doctor_unavailability.requested_by:uuid:yes:-",
      "doctor_unavailability.decided_by:uuid:yes:-",
      "doctor_unavailability.decided_at:timestamptz:yes:-",
      "doctor_unavailability.decision_note:text:yes:-",
      "notifications.related_change_request_id:uuid:yes:-",
      "notifications.related_absence_id:uuid:yes:-",
      "action_history.change_request_id:uuid:yes:-",
    ]) {
      assert.ok(flat.includes(`'${spec}'`), spec);
    }
  });

  it("self-checks every named check of the model tables (what CREATE TABLE IF NOT EXISTS would skip)", () => {
    const tables: Array<[PgTable, string]> = [
      [models.doctorUnavailability, "doctor_unavailability"],
      [models.appointmentChangeRequests, "appointment_change_requests"],
      [models.changeRequestEvents, "change_request_events"],
    ];
    for (const [table, name] of tables) {
      for (const c of getTableConfig(table).checks) {
        if (c.name === "doctor_unavailability_date_order_check") continue; // from 001
        assert.ok(flat.includes(`'${name}:${c.name}:c'`), c.name);
      }
    }
  });

  it("enforces the patient-response rule: proposal only while awaiting or approved, response only when approved", () => {
    assert.match(
      flat,
      /constraint change_requests_proposal_status_check check \(\(proposed_doctor_id is not null\) = \(status in \('awaiting_patient_confirmation', 'approved'\)\)\)/,
    );
    assert.match(flat, /constraint change_requests_response_status_check check \(\(patient_response_at is not null\) = \(status = 'approved'\)\)/);
    assert.doesNotMatch(flat, /change_requests_awaiting_check/);
  });

  it("documents a safe undo: guard first, dependents first, the index before its column, and the permanent enum values", () => {
    const undo = raw.slice(raw.indexOf("-- Undo"), raw.indexOf("\nbegin;"));
    assert.ok(undo.length > 0);
    assert.match(undo, /Deploy the pre-55 backend and app FIRST/);
    assert.match(undo, /Every number must be 0/);
    const order = [
      "drop column if exists change_request_id",
      "drop column if exists related_absence_id",
      "drop table if exists public.change_request_events",
      "drop table if exists public.appointment_change_requests",
      "drop index if exists public.idx_unavailability_doctor_status_dates",
      "drop column if exists status",
      "drop type if exists public.change_request_status",
    ].map((step) => undo.indexOf(step));
    assert.ok(order.every((i) => i >= 0), "every undo step is present");
    assert.deepEqual([...order].sort((a, b) => a - b), order, "undo steps are in dependency order");
    for (const v of ["'reassign'", "'change_request'", "'change_request_decided'", "'confirmation_needed'", "'patient_responded'", "'reassigned'", "'proposal_withdrawn'"]) {
      assert.ok(undo.slice(undo.indexOf("What stays")).includes(v), `${v} is listed as permanent`);
    }
  });

  it("ends with a self-check before commit that reads enum values from the catalog", () => {
    const check = flat.indexOf("010 check: enum value");
    assert.ok(check > 0 && check < flat.lastIndexOf("commit;"));
    assert.match(flat, /from pg_enum e join pg_type ty/);
    assert.match(flat, /010 check: rls is not enabled on %/);
    assert.match(flat, /010 check: the one-open-request-per-appointment index is missing/);
    assert.match(flat, /010 check: the slot-hold index is missing/);
    assert.match(flat, /010 check: agentdesk_app must not have % on change_request_events/);
  });
});
