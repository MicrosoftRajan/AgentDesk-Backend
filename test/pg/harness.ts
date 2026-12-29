/* Plan 55b. A throwaway PostgreSQL database for the integration suite (npm run test:pg).

Safety: it runs only against a LOCAL server (localhost / 127.0.0.1 / ::1) and only on a database whose
name starts with "agentdesk_test". It can never reach Supabase. It creates a fresh database per run,
replays sql/000 … sql/012 as the superuser (then 010 to 012 a second time, which must change nothing),
seeds fixed rows, and hands out a pool that connects as agentdesk_app, so the real grants and RLS
apply. The database is dropped at the end.

TEST_DATABASE_URL=postgres://postgres:<pw>@127.0.0.1:<port>/agentdesk_test   (a superuser on a local
Docker postgres:<major>, the same major version as the Supabase project). */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client, Pool } from "pg";
import * as schema from "../../src/models";

const SQL_DIR = path.join(__dirname, "..", "..", "sql");
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const APP_PASSWORD = "agentdesk_test_only_password";

export function testDatabaseUrl(): URL | undefined {
  const raw = process.env.TEST_DATABASE_URL;
  if (!raw) return undefined;
  const url = new URL(raw);
  if (!LOCAL_HOSTS.has(url.hostname)) throw new Error("TEST_DATABASE_URL must point at a local server (localhost or 127.0.0.1)");
  if (!url.pathname.slice(1).startsWith("agentdesk_test")) throw new Error('TEST_DATABASE_URL database name must start with "agentdesk_test"');
  return url;
}

const withDb = (url: URL, database: string) => {
  const next = new URL(url.toString());
  next.pathname = `/${database}`;
  return next.toString();
};

async function run(connectionString: string, text: string) {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    return await client.query(text);
  } finally {
    await client.end();
  }
}

/* Migration files in order: 000-… to 010-…, never the dev-/staging- scripts. 002 is skipped: it is
the alternative to 001 for a database that already had the login tables (plan 23), and it refuses
to run once 001 has created the clinic tables. */
export function migrationFiles(): string[] {
  return readdirSync(SQL_DIR)
    .filter((f) => /^\d{3}-.*\.sql$/.test(f) && !f.startsWith("002-"))
    .sort();
}

export const IDS = {
  users: {
    admin: "f0000000-0000-4000-8000-0000000000f1",
    admin2: "f0000000-0000-4000-8000-0000000000f2",
    reception: "e0000000-0000-4000-8000-00000000000e",
    rao: "d0000000-0000-4000-8000-0000000000d1",
    mehta: "d0000000-0000-4000-8000-0000000000d2",
    patientA: "a0000000-0000-4000-8000-00000000000a",
    patientB: "b0000000-0000-4000-8000-00000000000b",
  },
  doctors: { rao: "2a000000-0000-4000-8000-000000000001", mehta: "2b000000-0000-4000-8000-000000000002" },
  patients: { a: "1a000000-0000-4000-8000-000000000001", b: "1b000000-0000-4000-8000-000000000002" },
  visits: {
    /* A with Rao, 2026-11-27 10:00 */
    a: "3a000000-0000-4000-8000-000000000001",
    /* B with Rao, 2026-11-27 10:30 */
    b: "3b000000-0000-4000-8000-000000000002",
  },
} as const;

/* Fixed rows: two admins, a receptionist, two Cardiology doctors (Mon–Sat 09:00–13:00, 30 min), two
patients with logins, and two upcoming visits with Rao. */
export const SEED = `
insert into public.users (id, email, password_hash) values
  ('${IDS.users.admin}', 'admin@agentdesk.invalid', 'x'),
  ('${IDS.users.admin2}', 'admin2@agentdesk.invalid', 'x'),
  ('${IDS.users.reception}', 'desk@agentdesk.invalid', 'x'),
  ('${IDS.users.rao}', 'rao@agentdesk.invalid', 'x'),
  ('${IDS.users.mehta}', 'mehta@agentdesk.invalid', 'x'),
  ('${IDS.users.patientA}', 'a@agentdesk.invalid', 'x'),
  ('${IDS.users.patientB}', 'b@agentdesk.invalid', 'x');
insert into public.profiles (id, full_name, role) values
  ('${IDS.users.admin}', 'Admin One', 'admin'),
  ('${IDS.users.admin2}', 'Admin Two', 'admin'),
  ('${IDS.users.reception}', 'Front Desk', 'receptionist'),
  ('${IDS.users.rao}', 'Anita Rao', 'doctor'),
  ('${IDS.users.mehta}', 'Dev Mehta', 'doctor'),
  ('${IDS.users.patientA}', 'Asha Verma', 'patient'),
  ('${IDS.users.patientB}', 'Bina Shah', 'patient');
insert into public.doctors (id, profile_id, specialization, qualification, experience_years, consultation_fee) values
  ('${IDS.doctors.rao}', '${IDS.users.rao}', 'Cardiology', 'MBBS', 10, 500),
  ('${IDS.doctors.mehta}', '${IDS.users.mehta}', ' cardiology ', 'MBBS', 8, 500);
insert into public.patients (id, profile_id, full_name, phone, date_of_birth, gender) values
  ('${IDS.patients.a}', '${IDS.users.patientA}', 'Asha Verma', '+919800000001', '1990-06-15', 'female'),
  ('${IDS.patients.b}', '${IDS.users.patientB}', 'Bina Shah', '+919800000002', '1985-01-01', 'female');
insert into public.doctor_schedules (doctor_id, day_of_week, start_time, end_time, slot_duration_minutes)
select d, w, '09:00', '13:00', 30 from unnest(array['${IDS.doctors.rao}', '${IDS.doctors.mehta}']::uuid[]) d, generate_series(1, 6) w;
`;

export const RESET_VISITS = `
truncate public.change_request_events, public.notifications, public.action_history, public.appointment_change_requests, public.appointments cascade;
insert into public.appointments (id, patient_id, doctor_id, appointment_date, start_time, end_time, status, booked_by) values
  ('${IDS.visits.a}', '${IDS.patients.a}', '${IDS.doctors.rao}', '2026-11-27', '10:00', '10:30', 'scheduled', '${IDS.users.reception}'),
  ('${IDS.visits.b}', '${IDS.patients.b}', '${IDS.doctors.rao}', '2026-11-27', '10:30', '11:00', 'scheduled', '${IDS.users.reception}');
`;

const CATALOG_SNAPSHOT = `
select
  (select count(*) from pg_constraint where connamespace = 'public'::regnamespace) as constraints,
  (select count(*) from pg_indexes where schemaname = 'public') as indexes,
  (select count(*) from pg_policies where schemaname = 'public') as policies,
  (select count(*) from pg_enum) as enum_values,
  (select count(*) from information_schema.columns where table_schema = 'public') as columns`;

export type TestDatabase = {
  /* Superuser on the test database, for seeding and resets only. */
  admin: (text: string) => Promise<{ rows: any[] }>;
  /* Connects as agentdesk_app: the real grants and RLS. */
  appPool: Pool;
  db: ReturnType<typeof drizzle<typeof schema>>;
  /* Catalog counts before and after the second run of 010 to 012 (must be equal). */
  idempotency: { first: Record<string, string>; second: Record<string, string> };
  serverVersion: string;
  drop: () => Promise<void>;
};

/* Supabase's built-in roles, as nologin stubs (cluster-wide, so only if missing). */
export async function ensureSupabaseRoles(maintenance: string) {
  await run(
    maintenance,
    `do $$ begin
       if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
       if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
       if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
     end $$;`,
  );
}

/* Stubs for what Supabase provides: the extensions schema (003, btree_gist) and the Storage bucket
table that 008 inserts its private bucket into. Only the columns 008 uses. */
export const SUPABASE_STUBS = `create schema if not exists extensions;
  create schema if not exists storage;
  create table if not exists storage.buckets (id text primary key, name text not null, public boolean not null default false,
    file_size_limit bigint, allowed_mime_types text[]);`;

export const readSql = (file: string) => readFileSync(path.join(SQL_DIR, file), "utf8");

export async function createTestDatabase(url: URL): Promise<TestDatabase> {
  const name = `agentdesk_test_${process.pid}`;
  const maintenance = withDb(url, "postgres");
  await run(maintenance, `drop database if exists ${name} with (force)`);
  await run(maintenance, `create database ${name}`);
  await ensureSupabaseRoles(maintenance);
  const superuser = withDb(url, name);
  const admin = (text: string) => run(superuser, text);
  await admin(SUPABASE_STUBS);
  const files = migrationFiles();
  for (const file of files) await admin(readSql(file));
  const first = (await admin(CATALOG_SNAPSHOT)).rows[0];
  /* The last three migrations again (010, 011, 012): all must be no-ops the second time. */
  for (const file of files.slice(-3)) await admin(readSql(file));
  const second = (await admin(CATALOG_SNAPSHOT)).rows[0];
  await admin(`alter role agentdesk_app password '${APP_PASSWORD}'`);
  await admin(SEED);
  const serverVersion = (await admin("show server_version")).rows[0].server_version as string;

  const appUrl = new URL(superuser);
  appUrl.username = "agentdesk_app";
  appUrl.password = APP_PASSWORD;
  const appPool = new Pool({ connectionString: appUrl.toString(), max: 12 });
  return {
    admin,
    appPool,
    db: drizzle(appPool, { schema }),
    idempotency: { first, second },
    serverVersion,
    async drop() {
      await appPool.end();
      await run(maintenance, `drop database if exists ${name} with (force)`);
    },
  };
}

/* Plan 70c: a template database that stops before a given migration (for example "011"), with the
SEED rows, so each tamper case can start from its own fresh copy in well under a second. Every name
starts with "agentdesk_test_<pid>", so the name guard above still holds. */
export type ScratchDatabase = {
  name: string;
  /* Superuser connection string, for a test that needs its own Client (a transaction across queries). */
  connectionString: string;
  /* Superuser on the scratch database: one connection, one query text (may hold several statements). */
  admin: (text: string) => Promise<{ rows: any[] }>;
  drop: () => Promise<void>;
};
export type TemplateDatabase = {
  fresh: () => Promise<ScratchDatabase>;
  drop: () => Promise<void>;
};

export async function createTemplateDatabase(url: URL, before: string, label: string): Promise<TemplateDatabase> {
  const maintenance = withDb(url, "postgres");
  const template = `agentdesk_test_${process.pid}_tpl_${label}`;
  await run(maintenance, `drop database if exists ${template} with (force)`);
  await run(maintenance, `create database ${template}`);
  await ensureSupabaseRoles(maintenance);
  const templateUrl = withDb(url, template);
  await run(templateUrl, SUPABASE_STUBS);
  for (const file of migrationFiles().filter((f) => f < `${before}-`)) await run(templateUrl, readSql(file));
  await run(templateUrl, SEED);
  let n = 0;
  const copies = new Set<string>();
  return {
    async fresh() {
      const name = `agentdesk_test_${process.pid}_${label}_${++n}`;
      await run(maintenance, `drop database if exists ${name} with (force)`);
      await run(maintenance, `create database ${name} template ${template}`);
      copies.add(name);
      const dbUrl = withDb(url, name);
      return {
        name,
        connectionString: dbUrl,
        admin: (text: string) => run(dbUrl, text),
        async drop() {
          await run(maintenance, `drop database if exists ${name} with (force)`);
          copies.delete(name);
        },
      };
    },
    async drop() {
      for (const name of copies) await run(maintenance, `drop database if exists ${name} with (force)`);
      await run(maintenance, `drop database if exists ${template} with (force)`);
    },
  };
}
