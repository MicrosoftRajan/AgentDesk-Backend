/* Plan 49a: what sql/008-medical-records.sql must (and must not) do. It reads the SQL text only; nothing
runs against a database. The staging catalog check happens after you run the file. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { getTableConfig } from "drizzle-orm/pg-core";
import * as models from "../src/models";

const raw = readFileSync(path.join(__dirname, "..", "sql", "008-medical-records.sql"), "utf8");
/* The SQL without "--" comments, so the undo notes and the check queries never count as statements. */
const code = raw
  .split("\n")
  .map((line) => line.replace(/--.*$/, ""))
  .join("\n");
const flat = code.replace(/\s+/g, " ").toLowerCase();

describe("sql/008 medical records", () => {
  it("is one transaction that stops if 004 hasn't run", () => {
    assert.equal((flat.match(/\bbegin;/g) ?? []).length, 1);
    assert.equal((flat.match(/\bcommit;/g) ?? []).length, 1);
    assert.ok(flat.indexOf("begin;") < flat.indexOf("ai_actions_booking_actions_only"));
    assert.match(flat, /raise exception '008 needs 004 first/);
  });

  it("only adds: no drop, delete, truncate or rename outside comments", () => {
    assert.doesNotMatch(flat, /\bdrop\s+(table|type|policy|index|constraint|column)\b/);
    assert.doesNotMatch(flat, /\bdelete\s+from\b/);
    // A TRUNCATE statement (the self-check lists 'truncate' only as a privilege name to verify).
    assert.doesNotMatch(flat, /(^|;)\s*truncate\b/);
    assert.doesNotMatch(flat, /\brename\b/);
    assert.doesNotMatch(flat, /\bupdate\s+public\./);
  });

  it("adds the two history action types and the two record enums, idempotently", () => {
    assert.match(flat, /alter type public\.action_type add value if not exists 'upload_record';/);
    assert.match(flat, /alter type public\.action_type add value if not exists 'delete_record';/);
    const type = models.medicalRecordType.enumValues.map((v) => `'${v}'`).join(", ");
    assert.ok(flat.includes(`create type public.medical_record_type as enum (${type})`));
    const status = models.medicalRecordStatus.enumValues.map((v) => `'${v}'`).join(", ");
    assert.ok(flat.includes(`create type public.medical_record_status as enum (${status})`));
    assert.match(flat, /create table if not exists public\.medical_records/);
    assert.match(flat, /create index if not exists medical_records_patient_created_idx on public\.medical_records \(patient_id, created_at desc\)/);
  });

  it("matches the Drizzle model's foreign keys and limits", () => {
    assert.match(flat, /patient_id uuid not null references public\.patients \(id\) on delete restrict/);
    assert.match(flat, /uploaded_by uuid not null references public\.profiles \(id\),/);
    assert.match(flat, /status public\.medical_record_status not null default 'pending'/);
    assert.ok(flat.includes(`between 1 and ${models.MEDICAL_RECORD_TITLE_MAX})`));
    assert.ok(flat.includes(`between 1 and ${models.MEDICAL_RECORD_FILE_NAME_MAX})`));
    assert.ok(flat.includes(`size_bytes between 1 and ${models.MEDICAL_RECORD_MAX_BYTES})`));
    assert.ok(flat.includes(`char_length(storage_key) between 1 and ${models.MEDICAL_RECORD_STORAGE_KEY_MAX}`));
    const mimes = models.MEDICAL_RECORD_MIME_TYPES.map((m) => `'${m}'`).join(", ");
    assert.ok(flat.includes(`mime_type in (${mimes})`));
    // Every CHECK and the unique constraint named in the model is created by the SQL.
    const cfg = getTableConfig(models.medicalRecords);
    for (const c of cfg.checks) assert.ok(flat.includes(`constraint ${c.name} check`), c.name);
    assert.ok(flat.includes("constraint medical_records_storage_key_unique unique (storage_key)"));
  });

  it("turns RLS on, without forcing it", () => {
    assert.match(flat, /alter table public\.medical_records enable row level security;/);
    assert.doesNotMatch(flat, /disable row level security/);
    assert.doesNotMatch(flat, /force row level security/);
  });

  it("revokes everything from public, anon, authenticated and service_role", () => {
    assert.match(flat, /revoke all on table public\.medical_records from public, anon, authenticated, service_role;/);
    assert.doesNotMatch(flat, /grant [^;]* to (public|anon|authenticated|service_role)\b/);
  });

  it("grants agentdesk_app exactly select, insert, update and delete", () => {
    const grants = [...flat.matchAll(/grant ([^;]*?) on (?:table )?public\.medical_records to ([a-z_]+);/g)];
    assert.deepEqual(grants.map((g) => [g[1], g[2]]), [["select, insert, update, delete", "agentdesk_app"]]);
  });

  it("creates exactly four policies, one per command, all TO agentdesk_app only", () => {
    const policies = [...flat.matchAll(/create policy (\w+) on public\.medical_records for (\w+) to ([a-z_, ]+?) (using|with check)/g)];
    assert.deepEqual(
      policies.map((p) => [p[1], p[2], p[3]]),
      [
        ["medical_records_app_select", "select", "agentdesk_app"],
        ["medical_records_app_insert", "insert", "agentdesk_app"],
        ["medical_records_app_update", "update", "agentdesk_app"],
        ["medical_records_app_delete", "delete", "agentdesk_app"],
      ],
    );
    assert.equal((flat.match(/create policy/g) ?? []).length, 4);
  });

  it("creates a private bucket with the same size and type limits, and no storage policies", () => {
    const mimes = models.MEDICAL_RECORD_MIME_TYPES.map((m) => `'${m}'`).join(", ");
    assert.ok(
      flat.includes(
        `values ('${models.MEDICAL_RECORDS_BUCKET}', '${models.MEDICAL_RECORDS_BUCKET}', false, ${models.MEDICAL_RECORD_MAX_BYTES}, array[${mimes}]) on conflict (id) do nothing`,
      ),
    );
    assert.doesNotMatch(flat, /on storage\.objects/);
    assert.doesNotMatch(flat, /public\s*=\s*true/);
  });

  it("ends with a self-check covering RLS, policies, client grants, app grants and the bucket", () => {
    const check = flat.slice(flat.lastIndexOf("do $$"), flat.lastIndexOf("commit;"));
    assert.match(check, /relrowsecurity/);
    assert.match(check, /<> 4/);
    assert.match(check, /roles <> array\['agentdesk_app'\]::name\[\]/);
    assert.match(check, /array\['anon', 'authenticated', 'service_role'\]/);
    assert.match(check, /has_table_privilege\('agentdesk_app'/);
    assert.match(check, /array\['truncate', 'references', 'trigger'\]/);
    assert.match(check, /storage\.buckets where id = 'medical-records' and public = false/);
    assert.match(check, /schemaname = 'storage' and tablename = 'objects'/);
    assert.equal((check.match(/raise exception/g) ?? []).length >= 7, true);
  });
});
