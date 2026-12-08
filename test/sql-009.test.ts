/* Plan 54: what sql/009-favourite-doctors.sql must (and must not) do. It reads the SQL text only;
nothing runs against a database. The staging catalog check happens after you run the file. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { getTableConfig } from "drizzle-orm/pg-core";
import * as models from "../src/models";

const raw = readFileSync(path.join(__dirname, "..", "sql", "009-favourite-doctors.sql"), "utf8");
/* The SQL without "--" comments, so the undo notes and the check queries never count as statements. */
const code = raw
  .split("\n")
  .map((line) => line.replace(/--.*$/, ""))
  .join("\n");
const flat = code.replace(/\s+/g, " ").toLowerCase();
const TABLE = "public.patient_favourite_doctors";

describe("sql/009 favourite doctors", () => {
  it("is one transaction that stops if 008 hasn't run", () => {
    assert.equal((flat.match(/\bbegin;/g) ?? []).length, 1);
    assert.equal((flat.match(/\bcommit;/g) ?? []).length, 1);
    assert.match(flat, /raise exception '009 needs 008 first/);
    assert.ok(flat.indexOf("begin;") < flat.indexOf("009 needs 008 first"));
  });

  it("only adds: no drop, delete, truncate, rename, update, and no history action types", () => {
    assert.doesNotMatch(flat, /\bdrop\s+(table|type|policy|index|constraint|column)\b/);
    assert.doesNotMatch(flat, /\bdelete\s+from\b/);
    assert.doesNotMatch(flat, /(^|;)\s*truncate\b/);
    assert.doesNotMatch(flat, /\brename\b/);
    assert.doesNotMatch(flat, /\bupdate\s+public\./);
    assert.doesNotMatch(flat, /alter type/);
  });

  it("matches the Drizzle model: columns, cascades, the unique pair and the doctor index", () => {
    assert.match(flat, /create table if not exists public\.patient_favourite_doctors/);
    assert.match(flat, /id uuid primary key default gen_random_uuid\(\)/);
    assert.match(flat, /patient_id uuid not null references public\.patients \(id\) on delete cascade/);
    assert.match(flat, /doctor_id uuid not null references public\.doctors \(id\) on delete cascade/);
    assert.match(flat, /created_at timestamptz not null default now\(\)/);
    const cfg = getTableConfig(models.patientFavouriteDoctors);
    for (const u of cfg.uniqueConstraints) {
      const cols = u.columns.map((c) => c.name).join(", ");
      assert.ok(flat.includes(`constraint ${u.getName()} unique (${cols})`), String(u.getName()));
    }
    for (const i of cfg.indexes) assert.ok(flat.includes(`create index if not exists ${i.config.name} on ${TABLE}`), String(i.config.name));
  });

  it("turns RLS on without forcing it, and revokes everything from client roles", () => {
    assert.match(flat, /alter table public\.patient_favourite_doctors enable row level security;/);
    assert.doesNotMatch(flat, /disable row level security|force row level security/);
    assert.match(flat, /revoke all on table public\.patient_favourite_doctors from public, anon, authenticated, service_role;/);
    assert.doesNotMatch(flat, /grant [^;]* to (public|anon|authenticated|service_role)\b/);
  });

  it("grants agentdesk_app exactly select, insert and delete (no update)", () => {
    const grants = [...flat.matchAll(/grant ([^;]*?) on (?:table )?public\.patient_favourite_doctors to ([a-z_]+);/g)];
    assert.deepEqual(grants.map((g) => [g[1], g[2]]), [["select, insert, delete", "agentdesk_app"]]);
  });

  it("creates exactly three policies, all TO agentdesk_app only, each guarded by a pg_policies check", () => {
    const policies = [...flat.matchAll(/create policy (\w+) on public\.patient_favourite_doctors for (\w+) to ([a-z_, ]+?) (using|with check)/g)];
    assert.deepEqual(
      policies.map((p) => [p[1], p[2], p[3]]),
      [
        ["patient_favourite_doctors_app_select", "select", "agentdesk_app"],
        ["patient_favourite_doctors_app_insert", "insert", "agentdesk_app"],
        ["patient_favourite_doctors_app_delete", "delete", "agentdesk_app"],
      ],
    );
    for (const p of policies) assert.ok(flat.includes(`policyname = '${p[1]}'`), p[1]);
  });

  it("ends with a self-check before commit", () => {
    const check = flat.indexOf("009 check: rls is not enabled");
    assert.ok(check > 0 && check < flat.lastIndexOf("commit;"));
    assert.match(flat, /009 check: unique \(patient_id, doctor_id\) is missing/);
  });
});
