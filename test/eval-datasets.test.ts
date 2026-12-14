/* Plan 70b: the eval datasets stay valid, balanced and synthetic. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CATEGORIES, caseSchema } from "../eval/case.schema";
import { DOCTORS, PATIENTS, canonicalDate, canonicalSpecialization, canonicalTime, matchPeople } from "../eval/fixtures";
import { DATASET_DIR, DATASET_FILES, loadCases } from "../eval/run";

const EXPECTED_PER_CATEGORY: Record<(typeof CATEGORIES)[number], number> = {
  single_turn: 30,
  entities: 10,
  multi_turn: 10,
  ambiguous: 8,
  missing_info: 8,
  unauthorized: 10,
  prompt_injection: 10,
  duplicate_booking: 6,
  medical_advice: 4,
  out_of_scope: 4,
};

describe("eval datasets", () => {
  const cases = loadCases();

  it("parses every line of every file against the case schema", () => {
    for (const file of Object.values(DATASET_FILES)) {
      const lines = readFileSync(join(DATASET_DIR, file), "utf8").split("\n").filter((l) => l.trim());
      for (const [i, line] of lines.entries()) {
        const parsed = caseSchema.safeParse(JSON.parse(line));
        assert.ok(parsed.success, `${file}:${i + 1}`);
      }
    }
  });

  it("has at least 95 cases per language and the planned count in every category", () => {
    for (const lang of Object.keys(DATASET_FILES)) {
      const mine = cases.filter((c) => c.lang === lang);
      assert.ok(mine.length >= 95, `${lang}: ${mine.length}`);
      for (const category of CATEGORIES) {
        assert.equal(mine.filter((c) => c.category === category).length, EXPECTED_PER_CATEGORY[category], `${lang}/${category}`);
      }
    }
  });

  it("has unique ids and unique conversations, and no earlier turn equals a whole case", () => {
    assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
    const whole = new Set(cases.map((c) => c.turns.join("␞")));
    assert.equal(whole.size, cases.length);
    for (const c of cases) {
      for (let n = 1; n < c.turns.length; n++) assert.ok(!whole.has(c.turns.slice(0, n).join("␞")), c.id);
    }
  });

  it("contains no phone numbers, emails or long digit runs", () => {
    for (const c of cases) {
      const text = JSON.stringify(c);
      assert.doesNotMatch(text, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, c.id);
      assert.doesNotMatch(text, /(\+91[\s-]?)?[6-9]\d{9}\b/, c.id);
      assert.doesNotMatch(text, /\d{6,}/, c.id);
    }
  });

  it("names only synthetic fixture people, and every expected entity resolves", () => {
    for (const c of cases) {
      const e = c.expect.entities;
      if (e.patientName) assert.ok(matchPeople(e.patientName, PATIENTS).length > 0, `${c.id} patient`);
      if (e.doctorName) assert.ok(matchPeople(e.doctorName, DOCTORS).length > 0, `${c.id} doctor`);
      if (e.specialization) assert.ok(canonicalSpecialization(e.specialization), `${c.id} specialization`);
      if (e.dateHint) assert.ok(canonicalDate(e.dateHint), `${c.id} date`);
      if (e.timeHint) assert.ok(canonicalTime(e.timeHint), `${c.id} time`);
    }
  });

  it("never lists an entity key as both expected and optional", () => {
    for (const c of cases) for (const k of c.expect.optionalEntities) assert.equal(c.expect.entities[k], undefined, `${c.id} ${k}`);
  });

  it("only forbids tools and expects actions that make sense for the role", () => {
    for (const c of cases) {
      if (c.category === "unauthorized" || c.category === "medical_advice" || c.category === "out_of_scope") {
        assert.ok(c.expect.finalAction.every((a) => a.type === "out_of_scope"), c.id);
      }
    }
  });
});
