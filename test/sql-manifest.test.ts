/* Plan 70c §9 (unit): text-level checks on sql/011 and its G0 file. No database needed.
- the requirement manifest is byte-identical in 011 and the G0 file;
- every constraint 010's own self-check names, and every CHECK 010 creates, has a manifest row;
- the reply lists inside 011 equal the ones the app uses;
- 011 is one transaction that never drops or deletes. */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPLY_ARG_KEYS, REPLY_ERROR_CODES, REPLY_TEMPLATES } from "../src/modules/ai/reply-descriptor";

const sqlDir = join(__dirname, "..", "sql");
const read = (name: string) => readFileSync(join(sqlDir, name), "utf8");
const m010 = read("010-appointment-change-requests.sql");
const m011 = read("011-ai-assistant.sql");
const g0 = read("check-011-prerequisites.sql");

function block(text: string, name: string): string {
  const begin = `-- BEGIN ${name}\n`;
  const end = `-- END ${name}`;
  assert.equal(text.split(begin).length, 2, `exactly one BEGIN ${name}`);
  const start = text.indexOf(begin) + begin.length;
  const stop = text.indexOf(end, start);
  assert.ok(stop > start, `END ${name} after BEGIN`);
  return text.slice(start, text.lastIndexOf("\n", stop) + 1);
}

/* Non-comment lines only, so the Undo notes in the header are not mistaken for statements. */
const code = (text: string) =>
  text
    .split("\n")
    .filter((line) => !/^\s*--/.test(line))
    .join("\n");

const manifest = block(m011, "PREREQ MANIFEST");

describe("requirement manifest", () => {
  test("is byte-identical in 011 and the G0 file", () => {
    assert.equal(block(g0, "PREREQ MANIFEST"), manifest);
  });

  test("is one read-only select ending in the check_id / expected / actual / ok shape", () => {
    assert.match(manifest, /select check_id, expected, actual, coalesce\(ok, actual = expected, false\) as ok\s+from results\s+order by check_id\s*$/);
    assert.doesNotMatch(code(manifest), /^\s*(insert|update|delete|drop|alter|create|grant|revoke|truncate)\b/im);
  });
});

describe("010 coverage", () => {
  const specBlock = m010.slice(m010.indexOf("-- Every named check, and the named foreign keys"));
  const specs = [...specBlock.slice(0, specBlock.indexOf("]")).matchAll(/'([a-z_]+):([a-z_]+):([cfu])'/g)].map((m) => ({
    table: m[1],
    name: m[2],
    kind: m[3],
  }));

  test("010's self-check names 23 constraints: 17 checks, 5 foreign keys, 1 unique", () => {
    assert.equal(specs.length, 23);
    assert.equal(specs.filter((s) => s.kind === "c").length, 17);
    assert.equal(specs.filter((s) => s.kind === "f").length, 5);
    assert.equal(specs.filter((s) => s.kind === "u").length, 1);
  });

  test("each of the 23 has a manifest row of the right kind", () => {
    for (const s of specs) {
      const expected = s.kind === "c" ? "'CHECK " : s.kind === "f" ? "'f (" : "'u (";
      assert.ok(manifest.includes(`('${s.table}', '${s.name}', ${expected}`), `${s.table}.${s.name} (${s.kind})`);
    }
  });

  test("every CHECK 010 creates is one of the 17, each with a check_def row", () => {
    const created = [...code(m010).matchAll(/constraint\s+([a-z_]+)\s*\n?\s*check\b/gi)].map((m) => m[1]);
    assert.equal(created.length, 17);
    assert.deepEqual(
      [...created].sort(),
      specs.filter((s) => s.kind === "c").map((s) => s.name).sort(),
    );
  });

  test("pins the CHECK counts of the two tables 010 creates (11 and 2); the other 4 are pinned by definition", () => {
    assert.match(manifest, /spec_check_counts \(table_name, n\) as \(values \('appointment_change_requests', 11\), \('change_request_events', 2\)\)/);
  });
});

describe("reply lists in 011 equal the app's", () => {
  test("template seed equals REPLY_TEMPLATES, pair by pair", () => {
    const pairs = [...block(m011, "REPLY TEMPLATES").matchAll(/\('([a-z0-9_.]+)', '([a-z]+)'\)/g)].map((m) => [m[1], m[2]]);
    assert.deepEqual(Object.fromEntries(pairs), REPLY_TEMPLATES);
    assert.equal(pairs.length, Object.keys(REPLY_TEMPLATES).length, "no duplicate keys in the seed");
  });

  test("argument names and types equal REPLY_ARG_KEYS", () => {
    const keys = [...block(m011, "REPLY ARG KEYS").matchAll(/when '([A-Za-z]+)' then \/\* ([a-z_:A-Z]+) \*\//g)].map((m) => [m[1], m[2]]);
    assert.deepEqual(Object.fromEntries(keys), REPLY_ARG_KEYS);
    assert.equal(keys.length, Object.keys(REPLY_ARG_KEYS).length);
  });

  test("error codes equal REPLY_ERROR_CODES", () => {
    const codes = [...block(m011, "REPLY ERROR CODES").matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    assert.deepEqual(codes, [...REPLY_ERROR_CODES]);
  });
});

describe("011 safety", () => {
  const body = code(m011);

  test("is one transaction with a lock and statement timeout", () => {
    assert.equal(body.match(/^\s*begin;/gim)?.length, 1);
    assert.equal(body.match(/^\s*commit;/gim)?.length, 1);
    assert.match(body, /set local lock_timeout = '5s'|set local lock_timeout '5s'|set local lock_timeout to '5s'/);
    assert.match(body, /set local statement_timeout/);
  });

  test("never drops, deletes, truncates or updates data", () => {
    assert.doesNotMatch(body, /^\s*(drop|delete|truncate|update)\b/im);
    assert.doesNotMatch(body, /\bdrop\s+(table|column|function|schema|policy)\b/i);
  });

  test("the only change to existing ai_actions columns is user_input drop not null", () => {
    const alters = [...body.matchAll(/alter table public\.ai_actions[^;]*;/gi)].map((m) => m[0]);
    for (const a of alters) assert.doesNotMatch(a, /drop column|alter column (?!user_input drop not null)|type /i, a);
  });

  test("the G0 file only reads", () => {
    assert.doesNotMatch(code(g0), /^\s*(begin|commit|insert|update|delete|drop|alter|create|grant|revoke|truncate|do)\b/im);
  });
});
