/* Medical records API (plan 49b): two-step upload, server-side file checks (signature, type, size),
strict patient and doctor-care ownership, no orphan files or rows on any failure, the sweeper, the
5-minute link, delete, live events, and no storage keys or IDs in any response. */
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createApp } from "../src/app";
import type { UserRole } from "../src/models/enums";
import { MEDICAL_RECORD_MAX_BYTES, MEDICAL_RECORDS_PER_PATIENT } from "../src/models/medical-records";
import { createLiveHub, type LiveHub, type LivePublish } from "../src/modules/live/live.hub";
import { detectRecordMime } from "../src/modules/medical-records/file-signature";
import {
  createMedicalRecordsService,
  DELETE_DESCRIPTION,
  SIGNED_URL_SECONDS,
  STALE_AFTER_MS,
  UPLOAD_DESCRIPTION,
} from "../src/modules/medical-records/medical-records.service";
import { createSupabaseStorage, StorageError } from "../src/modules/medical-records/medical-records.storage";
import { signAccessToken } from "../src/utils/jwt";
import { FakeAuthRepository } from "./helpers/fake-auth-repository";
import { FakeMedicalRecordsRepository, FakeStorage } from "./helpers/fake-medical-records-repository";

const SECRET = new TextEncoder().encode("test-secret-that-is-long-enough-0123456789");
const NOW = new Date("2026-12-06T05:20:00.000Z"); // 10:50 in Asia/Kolkata
const TZ = "Asia/Kolkata";

const USER = {
  patientA: "a0000000-0000-4000-8000-00000000000a",
  patientB: "b0000000-0000-4000-8000-00000000000b",
  noProfile: "c0000000-0000-4000-8000-00000000000c",
  rao: "d0000000-0000-4000-8000-0000000000d1",
  kumar: "d0000000-0000-4000-8000-0000000000d2",
  reception: "e0000000-0000-4000-8000-00000000000e",
  admin: "f0000000-0000-4000-8000-00000000000f",
} as const;
const PAT_A = "1a000000-0000-4000-8000-000000000001";
const PAT_B = "1b000000-0000-4000-8000-000000000002";
const MISSING = "9e000000-0000-4000-8000-0000000fffff";

const PDF = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(40, 0x20)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40)]);
const EXE = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(46)]);

const TITLE = "Blood report Dr Mehta lab";
const details = (over: Record<string, unknown> = {}) => ({
  title: TITLE,
  recordType: "blood_test",
  recordDate: "2026-11-30",
  fileName: "cbc-report.pdf",
  mimeType: "application/pdf",
  sizeBytes: PDF.length,
  ...over,
});

type Json = Record<string, any>;

async function startApp() {
  const repo = new FakeMedicalRecordsRepository();
  repo.clock = () => NOW;
  repo.patients.set(USER.patientA, PAT_A);
  repo.patients.set(USER.patientB, PAT_B);
  repo.care.push({ doctorProfileId: USER.rao, patientId: PAT_A, date: "2026-11-20" });
  const storage = new FakeStorage();
  const events: LivePublish[] = [];
  const hub: LiveHub = { add: () => true, remove: () => {}, publish: (e) => void events.push(e), disconnectUser: () => 0, countFor: () => 0, size: () => 0 };
  const app = createApp({
    auth: {
      repo: new FakeAuthRepository(),
      email: { send: async () => {} },
      settings: { jwtSecret: SECRET, accessTokenTtlSeconds: 900, refreshTokenTtlDays: 30, frontendUrl: undefined, appScheme: "agentdesk" },
      clock: () => NOW,
      defer: () => {},
    },
    medicalRecords: { repo, storage, clock: () => NOW, timeZone: TZ },
    live: { hub },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/medical-records`;
  const bodies: string[] = [];
  async function call(method: string, path: string, opts: { token?: string; json?: unknown; bytes?: Buffer; type?: string } = {}) {
    const headers: Record<string, string> = {};
    let body: BodyInit | undefined;
    if (opts.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.json);
    } else if (opts.bytes) {
      headers["Content-Type"] = opts.type ?? "application/pdf";
      body = new Uint8Array(opts.bytes);
    }
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    const r = await fetch(base + path, { method, headers, body });
    const text = await r.text();
    bodies.push(text);
    return { status: r.status, json: (text ? JSON.parse(text) : {}) as Json };
  }
  return { repo, storage, events, call, bodies, close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections(); // the 413 test leaves a half-sent upload open
      }) };
}

const sign = (userId: string, role: UserRole) => signAccessToken({ userId, role }, SECRET, 900, NOW);

describe("medical records API (49b)", () => {
  let t: Awaited<ReturnType<typeof startApp>>;
  let tok: Record<keyof typeof USER, string>;
  beforeEach(async () => {
    t = await startApp();
    tok = {
      patientA: await sign(USER.patientA, "patient"),
      patientB: await sign(USER.patientB, "patient"),
      noProfile: await sign(USER.noProfile, "patient"),
      rao: await sign(USER.rao, "doctor"),
      kumar: await sign(USER.kumar, "doctor"),
      reception: await sign(USER.reception, "receptionist"),
      admin: await sign(USER.admin, "admin"),
    };
  });
  afterEach(async () => {
    // No response ever carries a storage key, a patient ID or a login ID.
    for (const body of t.bodies) {
      for (const secret of [PAT_A, PAT_B, USER.patientA, USER.patientB, USER.rao, "storageKey", "storage_key", "patientId", "uploadedBy"]) {
        assert.ok(!body.includes(secret), `a response leaked ${secret}`);
      }
    }
    await t.close();
  });

  /** Steps 1 and 2 for patient A; returns the ready record. */
  async function uploadA(over: Record<string, unknown> = {}, bytes = PDF, type = "application/pdf") {
    const created = await t.call("POST", "/", { token: tok.patientA, json: details({ mimeType: type, sizeBytes: bytes.length, ...over }) });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const id = created.json.data.record.id as string;
    const up = await t.call("POST", `/${id}/file`, { token: tok.patientA, bytes, type });
    return { id, up };
  }

  describe("who may call", () => {
    it("refuses a missing token and the front desk on every route", async () => {
      const routes: [string, string][] = [["POST", "/"], ["POST", `/${MISSING}/file`], ["GET", "/mine"], ["GET", `/patients/${PAT_A}`], ["GET", `/${MISSING}/file`], ["DELETE", `/${MISSING}`]];
      for (const [m, p] of routes) {
        assert.equal((await t.call(m, p)).status, 401, `${m} ${p} no token`);
        for (const role of ["reception", "admin"] as const) assert.equal((await t.call(m, p, { token: tok[role] })).status, 403, `${m} ${p} ${role}`);
      }
    });

    it("doctors can't upload, list a patient's own list, or delete", async () => {
      assert.equal((await t.call("POST", "/", { token: tok.rao, json: details() })).status, 403);
      assert.equal((await t.call("GET", "/mine", { token: tok.rao })).status, 403);
      assert.equal((await t.call("DELETE", `/${MISSING}`, { token: tok.rao })).status, 403);
    });

    it("a patient login without a patient profile is told to finish it", async () => {
      const r = await t.call("POST", "/", { token: tok.noProfile, json: details() });
      assert.equal(r.status, 404);
      assert.equal(r.json.error.code, "PATIENT_NOT_FOUND");
    });
  });

  describe("step 1: details", () => {
    it("creates a hidden pending record with a server-made storage key", async () => {
      const r = await t.call("POST", "/", { token: tok.patientA, json: details() });
      assert.equal(r.status, 201);
      assert.equal(r.json.data.record.status, "pending");
      const row = t.repo.rows.get(r.json.data.record.id)!;
      assert.match(row.storageKey, /^r\/[0-9a-f-]{36}$/, "random, with no patient or login ID (it appears in signed links)");
      assert.equal(row.uploadedBy, USER.patientA);
      assert.equal((await t.call("GET", "/mine", { token: tok.patientA })).json.data.records.length, 0, "pending is never listed");
    });

    it("validates every field and refuses extra ones", async () => {
      const bad = [
        { title: "" },
        { title: "x".repeat(121) },
        { title: "line\nbreak" },
        { recordType: "xray" },
        { recordDate: "2026-02-30" },
        { recordDate: "2026-12-07" }, // tomorrow
        { fileName: "../../etc/passwd" },
        { fileName: "a\\b.pdf" },
        { mimeType: "application/x-msdownload" },
        { mimeType: "image/gif" },
        { sizeBytes: 0 },
        { sizeBytes: MEDICAL_RECORD_MAX_BYTES + 1 },
        { sizeBytes: 1.5 },
        { storageKey: "x/y" },
        { patientId: PAT_B },
      ];
      for (const over of bad) {
        const r = await t.call("POST", "/", { token: tok.patientA, json: details(over) });
        assert.equal(r.status, 400, JSON.stringify(over));
      }
      assert.equal(t.repo.rows.size, 0);
    });

    it("stops at the per-patient limit (pending counts too)", async () => {
      for (let i = 0; i < MEDICAL_RECORDS_PER_PATIENT; i++) assert.equal((await t.call("POST", "/", { token: tok.patientA, json: details() })).status, 201);
      const r = await t.call("POST", "/", { token: tok.patientA, json: details() });
      assert.equal(r.status, 409);
      assert.equal(r.json.error.code, "RECORD_LIMIT_REACHED");
      assert.equal((await t.call("POST", "/", { token: tok.patientB, json: details() })).status, 201, "another patient isn't affected");
    });
  });

  describe("step 2: the file", () => {
    it("stores a PDF, marks it ready with one history row, announces it to the patient only", async () => {
      const { id, up } = await uploadA();
      assert.equal(up.status, 200, JSON.stringify(up.json));
      assert.deepEqual(Object.keys(up.json.data.record).sort(), ["canDelete", "fileName", "id", "mimeType", "recordDate", "recordType", "sizeBytes", "title", "uploadedAt"]);
      assert.equal(up.json.data.record.canDelete, true);
      const row = t.repo.rows.get(id)!;
      assert.equal(row.status, "ready");
      assert.deepEqual(t.storage.objects.get(row.storageKey)?.contentType, "application/pdf");
      assert.equal(t.repo.history.length, 1);
      const h = t.repo.history[0]!;
      assert.equal(h.actionType, "upload_record");
      assert.equal(h.description, UPLOAD_DESCRIPTION);
      assert.ok(!JSON.stringify(h).includes(TITLE) && !JSON.stringify(h).includes("cbc-report"), "no title or file name in history");
      assert.deepEqual(t.events, [{ type: "medical_records.changed", patientProfileId: USER.patientA }]);
      const list = await t.call("GET", "/mine", { token: tok.patientA });
      assert.deepEqual(list.json.data.records.map((r: Json) => r.id), [id]);
    });

    it("accepts PNG and JPEG by their real signature", async () => {
      assert.equal((await uploadA({ fileName: "scan.png" }, PNG, "image/png")).up.status, 200);
      assert.equal((await uploadA({ fileName: "scan.jpg" }, JPEG, "image/jpeg")).up.status, 200);
    });

    it("refuses bytes that aren't PDF, JPEG or PNG, whatever the name or Content-Type says", async () => {
      const created = await t.call("POST", "/", { token: tok.patientA, json: details({ sizeBytes: EXE.length }) });
      const id = created.json.data.record.id;
      const r = await t.call("POST", `/${id}/file`, { token: tok.patientA, bytes: EXE, type: "application/pdf" });
      assert.equal(r.status, 415);
      assert.equal(r.json.error.code, "UNSUPPORTED_FILE_TYPE");
      assert.equal(t.storage.objects.size, 0);
    });

    it("refuses a Content-Type that isn't one of the three types", async () => {
      const created = await t.call("POST", "/", { token: tok.patientA, json: details() });
      const r = await t.call("POST", `/${created.json.data.record.id}/file`, { token: tok.patientA, bytes: PDF, type: "text/plain" });
      assert.equal(r.status, 415);
    });

    it("refuses a file that doesn't match its details (type, Content-Type or size)", async () => {
      const cases: [Record<string, unknown>, Buffer, string][] = [
        [{}, PNG, "image/png"], // declared PDF, real PNG
        [{ mimeType: "image/png", sizeBytes: PNG.length }, PNG, "image/jpeg"], // Content-Type lies
        [{ sizeBytes: PDF.length + 1 }, PDF, "application/pdf"], // size differs
      ];
      for (const [over, bytes, type] of cases) {
        const created = await t.call("POST", "/", { token: tok.patientA, json: details(over) });
        const r = await t.call("POST", `/${created.json.data.record.id}/file`, { token: tok.patientA, bytes, type });
        assert.equal(r.status, 400, JSON.stringify(over));
        assert.equal(r.json.error.code, "FILE_MISMATCH");
      }
      assert.equal(t.storage.objects.size, 0);
    });

    it("refuses a body over 10 MB before the service sees it", async () => {
      const created = await t.call("POST", "/", { token: tok.patientA, json: details() });
      const big = Buffer.concat([PDF, Buffer.alloc(MEDICAL_RECORD_MAX_BYTES)]);
      const r = await t.call("POST", `/${created.json.data.record.id}/file`, { token: tok.patientA, bytes: big });
      assert.equal(r.status, 413);
      assert.equal(t.storage.objects.size, 0);
    });

    it("only the owner can send the file, and only once", async () => {
      const created = await t.call("POST", "/", { token: tok.patientA, json: details() });
      const id = created.json.data.record.id;
      assert.equal((await t.call("POST", `/${id}/file`, { token: tok.patientB, bytes: PDF })).status, 404);
      assert.equal((await t.call("POST", `/${id}/file`, { token: tok.patientA, bytes: PDF })).status, 200);
      const again = await t.call("POST", `/${id}/file`, { token: tok.patientA, bytes: PDF });
      assert.equal(again.status, 409);
      assert.equal(t.storage.objects.size, 1);
    });

    it("a failed store leaves no row and no object", async () => {
      t.storage.fail.add("put");
      const { id, up } = await uploadA();
      assert.equal(up.status, 502);
      assert.equal(up.json.error.code, "STORAGE_FAILED");
      assert.equal(t.repo.rows.has(id), false);
      assert.equal(t.storage.objects.size, 0);
      assert.equal(t.repo.history.length, 0);
    });

    it("a failed final step removes the stored object and the row", async () => {
      t.repo.fail.add("markReady");
      const { id, up } = await uploadA();
      assert.equal(up.status, 500);
      assert.equal(t.repo.rows.has(id), false);
      assert.equal(t.storage.objects.size, 0, "no orphan object");
      assert.equal(t.repo.history.length, 0);
      assert.deepEqual(t.events, []);
    });

    it("if clean-up also fails, the row stays hidden and the sweeper finishes it", async () => {
      t.repo.fail.add("markReady");
      t.storage.fail.add("remove");
      const { id, up } = await uploadA();
      assert.equal(up.status, 500);
      assert.equal(t.repo.rows.get(id)?.status, "pending", "hidden, never listed");
      assert.equal(t.storage.objects.size, 1);
      const later = new Date(NOW.getTime() + STALE_AFTER_MS + 1);
      const sweeper = createMedicalRecordsService({ repo: t.repo, storage: t.storage, clock: () => later, timeZone: TZ });
      assert.equal(await sweeper.sweep(), 1);
      assert.equal(t.repo.rows.size, 0);
      assert.equal(t.storage.objects.size, 0);
    });
  });

  /* Plan 81 (F3, F9): a second request, the sweeper or an unclear storage answer must never destroy a
  record that is already saved. */
  describe("concurrent and unclear uploads (plan 81)", () => {
    it("two uploads of one record at once: one wins, and the loser never deletes the saved record", async () => {
      const created = await t.call("POST", "/", { token: tok.patientA, json: details() });
      const id = created.json.data.record.id as string;
      // Hold both requests at the storage step, so both have already seen the record as pending.
      const put = t.storage.put.bind(t.storage);
      let arrived = 0;
      let open!: () => void;
      const both = new Promise<void>((r) => (open = r));
      let firstReady: Promise<unknown> = Promise.resolve();
      const markReady = t.repo.markReady.bind(t.repo);
      t.repo.markReady = (...args) => {
        const done = markReady(...args);
        firstReady = done;
        return done;
      };
      t.storage.put = async (...args) => {
        if (++arrived === 2) open();
        await both;
        try {
          await put(...args);
        } catch (error) {
          await new Promise((r) => setTimeout(r, 30)); // the loser hears "already exists" after the winner finished
          await firstReady;
          throw error;
        }
      };
      const send = () => t.call("POST", `/${id}/file`, { token: tok.patientA, bytes: PDF });
      const results = await Promise.all([send(), send()]);
      assert.equal(t.repo.rows.get(id)?.status, "ready", "the saved record is still there");
      assert.equal(t.storage.objects.size, 1);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      assert.equal(t.repo.history.length, 1);
    });

    it("an upload that saved but reported a database error keeps its record", async () => {
      const markReady = t.repo.markReady.bind(t.repo);
      t.repo.markReady = async (...args) => {
        await markReady(...args);
        throw Object.assign(new Error("connection lost after commit"), { code: "08006" });
      };
      const { id, up } = await uploadA();
      assert.equal(up.status, 500);
      assert.equal(t.repo.rows.get(id)?.status, "ready");
      assert.equal(t.storage.objects.size, 1);
    });

    it("the sweeper leaves a record that became ready after it was listed as stale", async () => {
      const created = await t.call("POST", "/", { token: tok.patientA, json: details() });
      const id = created.json.data.record.id as string;
      const later = new Date(NOW.getTime() + STALE_AFTER_MS + 1);
      const stale = t.repo.stale.bind(t.repo);
      t.repo.stale = async (...args) => {
        const rows = await stale(...args);
        assert.equal((await t.call("POST", `/${id}/file`, { token: tok.patientA, bytes: PDF })).status, 200);
        return rows;
      };
      const sweeper = createMedicalRecordsService({ repo: t.repo, storage: t.storage, clock: () => later, timeZone: TZ });
      assert.equal(await sweeper.sweep(), 0);
      assert.equal(t.repo.rows.get(id)?.status, "ready");
      assert.equal(t.storage.objects.size, 1);
    });

    it("a store that timed out may have worked: the hidden row stays so the sweeper removes both", async () => {
      const put = t.storage.put.bind(t.storage);
      t.storage.put = async (...args) => {
        await put(...args);
        throw new StorageError(504);
      };
      const { id, up } = await uploadA();
      assert.equal(up.status, 502);
      assert.equal(t.repo.rows.get(id)?.status, "pending");
      const later = new Date(NOW.getTime() + STALE_AFTER_MS + 1);
      assert.equal(await createMedicalRecordsService({ repo: t.repo, storage: t.storage, clock: () => later, timeZone: TZ }).sweep(), 1);
      assert.equal(t.repo.rows.size, 0);
      assert.equal(t.storage.objects.size, 0);
    });
  });

  describe("reading", () => {
    it("each patient sees only their own ready records", async () => {
      await uploadA();
      assert.equal((await t.call("GET", "/mine", { token: tok.patientB })).json.data.records.length, 0);
      const mine = await t.call("GET", "/mine", { token: tok.patientA });
      assert.equal(mine.json.data.pagination.total, 1);
    });

    it("a doctor who cares for the patient can list them (read only); another doctor can't", async () => {
      await uploadA();
      const rao = await t.call("GET", `/patients/${PAT_A}`, { token: tok.rao });
      assert.equal(rao.status, 200);
      assert.equal(rao.json.data.records.length, 1);
      assert.equal(rao.json.data.records[0].canDelete, false);
      assert.equal((await t.call("GET", `/patients/${PAT_A}`, { token: tok.kumar })).status, 404);
      assert.equal((await t.call("GET", `/patients/${PAT_B}`, { token: tok.rao })).status, 404);
    });

    it("gives a 5-minute link to the owner and a caring doctor only", async () => {
      const { id } = await uploadA();
      const own = await t.call("GET", `/${id}/file`, { token: tok.patientA });
      assert.equal(own.status, 200);
      assert.equal(own.json.data.expiresInSeconds, SIGNED_URL_SECONDS);
      assert.match(own.json.data.url, /^https:\/\/storage\.test\/sign\//);
      assert.equal((await t.call("GET", `/${id}/file`, { token: tok.rao })).status, 200);
      assert.equal((await t.call("GET", `/${id}/file`, { token: tok.patientB })).status, 404);
      assert.equal((await t.call("GET", `/${id}/file`, { token: tok.kumar })).status, 404);
      assert.equal((await t.call("GET", `/${MISSING}/file`, { token: tok.patientA })).status, 404);
    });

    it("never gives a link to a record that isn't ready", async () => {
      const created = await t.call("POST", "/", { token: tok.patientA, json: details() });
      assert.equal((await t.call("GET", `/${created.json.data.record.id}/file`, { token: tok.patientA })).status, 404);
    });
  });

  describe("delete", () => {
    it("the uploader deletes: hidden, object removed, row removed, one history row, announced", async () => {
      const { id } = await uploadA();
      const key = t.repo.rows.get(id)!.storageKey;
      t.events.length = 0;
      const r = await t.call("DELETE", `/${id}`, { token: tok.patientA });
      assert.equal(r.status, 204);
      assert.equal(t.repo.rows.has(id), false);
      assert.equal(t.storage.objects.has(key), false);
      const h = t.repo.history.at(-1)!;
      assert.equal(h.actionType, "delete_record");
      assert.equal(h.description, DELETE_DESCRIPTION);
      assert.equal(h.afterState.status, "deleted");
      assert.deepEqual(t.events, [{ type: "medical_records.changed", patientProfileId: USER.patientA }]);
    });

    it("another patient can't delete it", async () => {
      const { id } = await uploadA();
      assert.equal((await t.call("DELETE", `/${id}`, { token: tok.patientB })).status, 404);
      assert.equal(t.repo.rows.get(id)?.status, "ready");
    });

    it("if removing the object fails, the record is still hidden and the sweeper finishes it", async () => {
      const { id } = await uploadA();
      t.storage.fail.add("remove");
      assert.equal((await t.call("DELETE", `/${id}`, { token: tok.patientA })).status, 204);
      assert.equal(t.repo.rows.get(id)?.status, "deleting");
      assert.equal((await t.call("GET", "/mine", { token: tok.patientA })).json.data.records.length, 0);
      assert.equal((await t.call("GET", `/${id}/file`, { token: tok.patientA })).status, 404);
      const later = new Date(NOW.getTime() + STALE_AFTER_MS + 1);
      await createMedicalRecordsService({ repo: t.repo, storage: t.storage, clock: () => later, timeZone: TZ }).sweep();
      assert.equal(t.repo.rows.size, 0);
      assert.equal(t.storage.objects.size, 0);
    });

    it("the sweeper leaves fresh pending uploads and ready records alone", async () => {
      await uploadA();
      await t.call("POST", "/", { token: tok.patientA, json: details() });
      assert.equal(await createMedicalRecordsService({ repo: t.repo, storage: t.storage, clock: () => NOW, timeZone: TZ }).sweep(), 0);
      assert.equal(t.repo.rows.size, 2);
    });
  });
});

describe("file signatures (49b)", () => {
  it("detects PDF, PNG and JPEG by their first bytes only", () => {
    assert.equal(detectRecordMime(PDF), "application/pdf");
    assert.equal(detectRecordMime(PNG), "image/png");
    assert.equal(detectRecordMime(JPEG), "image/jpeg");
    for (const bytes of [EXE, Buffer.from("GIF89a"), Buffer.from("%PD"), Buffer.alloc(0), Buffer.from("<html>")]) {
      assert.equal(detectRecordMime(bytes), null);
    }
  });
});

describe("Supabase storage client (49b)", () => {
  const KEY = "service-role-secret-value";
  function fake(responses: Response[]) {
    const calls: { url: string; init: RequestInit }[] = [];
    const doFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return responses.shift()!;
    }) as typeof fetch;
    return { calls, storage: createSupabaseStorage({ url: "https://proj.supabase.co/", serviceRoleKey: KEY, fetch: doFetch }) };
  }

  it("uploads to the private bucket without overwriting, with the key only in headers", async () => {
    const { calls, storage } = fake([new Response("{}", { status: 200 })]);
    await storage.put("p1/abc", Buffer.from("x"), "application/pdf");
    assert.equal(calls[0]!.url, "https://proj.supabase.co/storage/v1/object/medical-records/p1/abc");
    const h = calls[0]!.init.headers as Record<string, string>;
    assert.equal(h.Authorization, `Bearer ${KEY}`);
    assert.equal(h["x-upsert"], "false");
    assert.ok(!calls[0]!.url.includes(KEY));
  });

  it("builds a full signed URL, and its errors never include the key or the path", async () => {
    const ok = fake([new Response(JSON.stringify({ signedURL: "/object/sign/medical-records/p1/abc?token=t" }), { status: 200 })]);
    assert.equal(await ok.storage.signedUrl("p1/abc", 300), "https://proj.supabase.co/storage/v1/object/sign/medical-records/p1/abc?token=t");
    assert.deepEqual(JSON.parse(String(ok.calls[0]!.init.body)), { expiresIn: 300 });
    const bad = fake([new Response("denied", { status: 403 })]);
    await assert.rejects(bad.storage.signedUrl("p1/abc", 300), (e: unknown) => e instanceof StorageError && !String((e as Error).message).includes(KEY) && !String((e as Error).message).includes("p1/abc"));
  });

  it("treats an already-missing object as removed, but a real failure as a failure", async () => {
    await fake([new Response("", { status: 404 })]).storage.remove("k");
    await fake([new Response('{"error":"not_found","message":"Object not found"}', { status: 400 })]).storage.remove("k");
    await assert.rejects(fake([new Response('{"error":"InvalidKey"}', { status: 400 })]).storage.remove("k"), StorageError);
    await assert.rejects(fake([new Response("", { status: 500 })]).storage.remove("k"), StorageError);
  });
});

describe("Supabase storage client: conflicts and timeouts (plan 81)", () => {
  const make = (doFetch: typeof fetch, timeouts?: { transferMs: number; requestMs: number }) =>
    createSupabaseStorage({ url: "https://project.supabase.co", serviceRoleKey: "service-key-value", fetch: doFetch, timeouts });

  it("reports an existing object as 409, also when Supabase answers 400 with a Duplicate body", async () => {
    for (const [status, body] of [[409, "{}"], [400, '{"statusCode":"409","error":"Duplicate","message":"The resource already exists"}']] as const) {
      const storage = make(async () => new Response(body, { status }));
      await assert.rejects(storage.put("r/x", PDF, "application/pdf"), (e) => e instanceof StorageError && e.status === 409);
    }
    const other = make(async () => new Response('{"message":"Invalid key"}', { status: 400 }));
    await assert.rejects(other.put("r/x", PDF, "application/pdf"), (e) => e instanceof StorageError && e.status === 400);
  });

  it("gives up on a storage call that never answers", async () => {
    const never: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason as Error)));
    const storage = make(never, { transferMs: 30, requestMs: 30 });
    const outcome = (p: Promise<unknown>) =>
      Promise.race([p.then(() => "ok", (e: unknown) => (e instanceof StorageError ? e.status : "other")), new Promise((r) => setTimeout(() => r("still waiting"), 500))]);
    assert.equal(await outcome(storage.put("r/x", PDF, "application/pdf")), 504);
    assert.equal(await outcome(storage.remove("r/x")), 504);
    assert.equal(await outcome(storage.signedUrl("r/x", 60)), 504);
  });
});

describe("live routing (49b)", () => {
  it("medical_records.changed reaches only that patient, and carries no IDs", () => {
    const hub = createLiveHub();
    const sent: Record<string, string[]> = {};
    const socket = (name: string) => ({ readyState: 1, send: (d: string) => void (sent[name] ??= []).push(d) });
    hub.add(socket("a"), { userId: USER.patientA, role: "patient" });
    hub.add(socket("b"), { userId: USER.patientB, role: "patient" });
    hub.add(socket("rao"), { userId: USER.rao, role: "doctor" });
    hub.add(socket("desk"), { userId: USER.reception, role: "receptionist" });
    hub.publish({ type: "medical_records.changed", patientProfileId: USER.patientA });
    assert.deepEqual(Object.keys(sent), ["a"]);
    assert.deepEqual(JSON.parse(sent.a![0]!), { type: "medical_records.changed" });
  });
});
