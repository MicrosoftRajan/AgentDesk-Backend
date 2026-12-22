import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createTableRelationsHelpers,
  extractTablesRelationalConfig,
  getTableColumns,
  getTableName,
  is,
  normalizeRelation,
  SQL,
} from "drizzle-orm";
import { getTableConfig, PgDialect, type PgColumn, type PgTable } from "drizzle-orm/pg-core";
import * as models from "../src/models";

const dialect = new PgDialect();
const tables: PgTable[] = [
  models.users,
  models.profiles,
  models.doctors,
  models.doctorSchedules,
  models.doctorUnavailability,
  models.patients,
  models.appointments,
  models.aiActions,
  models.actionHistory,
  models.notifications,
  models.refreshTokens,
  models.passwordResetTokens,
  models.emailVerificationTokens,
  models.aiSummaryRequests,
  models.prescriptions,
  models.prescriptionItems,
  models.medicalRecords,
  models.patientFavouriteDoctors,
  models.appointmentChangeRequests,
  models.changeRequestEvents,
  models.aiConversations,
  models.aiRequests,
  models.securityEvents,
];

function sqlText(chunk: SQL) {
  return dialect.sqlToQuery(chunk).sql;
}

function columns(table: PgTable): PgColumn[] {
  return Object.values(getTableColumns(table));
}

function fk(table: PgTable, column: string) {
  const found = getTableConfig(table).foreignKeys.filter((f) =>
    f.reference().columns.some((c) => c.name === column),
  );
  assert.equal(found.length, 1, `${getTableName(table)}.${column} has one foreign key`);
  const ref = found[0]!.reference();
  return {
    target: `${getTableName(ref.foreignTable)}.${ref.foreignColumns[0]!.name}`,
    onDelete: found[0]!.onDelete ?? "no action",
  };
}

function indexNames(table: PgTable) {
  return getTableConfig(table).indexes.map((i) => i.config.name);
}

function index(table: PgTable, name: string) {
  const found = getTableConfig(table).indexes.find((i) => i.config.name === name);
  assert.ok(found, `${getTableName(table)} has index ${name}`);
  return found.config;
}

function defaultOf(column: PgColumn): string | undefined {
  if (!column.hasDefault) return undefined;
  return is(column.default, SQL) ? `sql:${sqlText(column.default)}` : JSON.stringify(column.default);
}

describe("models", () => {
  it("defines the ten ER tables, the three auth token tables, the 39e audit table, the 48a prescription tables and the 49a medical records table, the plan 54 favourites table, the plan 55 change request and event tables, the plan 70c AI conversation and request tables, the plan 82 security events table, and no others", () => {
    assert.deepEqual(tables.map(getTableName).sort(), [
      "action_history",
      "ai_actions",
      "ai_conversations",
      "ai_requests",
      "ai_summary_requests",
      "appointment_change_requests",
      "appointments",
      "change_request_events",
      "doctor_schedules",
      "doctor_unavailability",
      "doctors",
      "email_verification_tokens",
      "medical_records",
      "notifications",
      "password_reset_tokens",
      "patient_favourite_doctors",
      "patients",
      "prescription_items",
      "prescriptions",
      "profiles",
      "refresh_tokens",
      "security_events",
      "users",
    ]);
  });

  it("enums have exactly the ER values", () => {
    assert.deepEqual(models.userRole.enumName, "user_role");
    assert.deepEqual(models.userRole.enumValues, ["admin", "receptionist", "doctor", "patient"]);
    assert.deepEqual(models.gender.enumName, "gender");
    assert.deepEqual(models.gender.enumValues, ["male", "female", "other"]);
    assert.deepEqual(models.appointmentStatus.enumName, "appointment_status");
    assert.deepEqual(models.appointmentStatus.enumValues, [
      "scheduled",
      "completed",
      "cancelled",
      "no_show",
      "rescheduled",
      "in_consultation",
    ]);
    assert.deepEqual(models.actionType.enumName, "action_type");
    assert.deepEqual(models.actionType.enumValues, [
      "book",
      "reschedule",
      "cancel",
      "start_consultation",
      "complete",
      "mark_no_show",
      "prescribe",
      "upload_record",
      "delete_record",
      // Plan 55 (sql/010).
      "reassign",
    ]);
    assert.deepEqual(models.actionStatus.enumName, "action_status");
    assert.deepEqual(models.actionStatus.enumValues, ["pending", "approved", "rejected", "expired"]);
    assert.deepEqual(models.notificationType.enumName, "notification_type");
    assert.deepEqual(models.notificationType.enumValues, [
      "booked",
      "rescheduled",
      "cancelled",
      "reminder",
      "action_pending",
      "completed",
      // Plan 55 (sql/010).
      "change_request",
      "change_request_decided",
      "confirmation_needed",
      "patient_responded",
      "reassigned",
      "proposal_withdrawn",
    ]);
    assert.deepEqual(models.medicalRecordType.enumName, "medical_record_type");
    assert.deepEqual(models.medicalRecordType.enumValues, [
      "blood_test",
      "imaging",
      "outside_prescription",
      "discharge_summary",
      "other",
    ]);
    assert.deepEqual(models.medicalRecordStatus.enumName, "medical_record_status");
    assert.deepEqual(models.medicalRecordStatus.enumValues, ["pending", "ready", "deleting"]);
    assert.deepEqual(models.changeRequestKind.enumName, "change_request_kind");
    assert.deepEqual(models.changeRequestKind.enumValues, ["replace_doctor", "reschedule"]);
    assert.deepEqual(models.changeRequestStatus.enumName, "change_request_status");
    assert.deepEqual(models.changeRequestStatus.enumValues, [
      "pending",
      "under_review",
      "awaiting_patient_confirmation",
      "approved",
      "rejected",
      "withdrawn",
    ]);
    assert.deepEqual(models.OPEN_CHANGE_REQUEST_STATUSES, ["pending", "under_review", "awaiting_patient_confirmation"]);
    assert.deepEqual(models.absenceKind.enumName, "absence_kind");
    assert.deepEqual(models.absenceKind.enumValues, ["leave", "blocked_time", "emergency"]);
    assert.deepEqual(models.absenceStatus.enumName, "absence_status");
    assert.deepEqual(models.absenceStatus.enumValues, ["pending", "approved", "rejected", "withdrawn"]);
  });

  it("users: login data only, case-insensitive unique email", () => {
    assert.deepEqual(columns(models.users).map((c) => c.name), [
      "id",
      "email",
      "password_hash",
      "email_verified_at",
      // Plan 82 (sql/012).
      "disabled_at",
      "token_version",
      "created_at",
      "updated_at",
    ]);
    const idx = index(models.users, "users_email_lower_unique");
    assert.equal(idx.unique, true);
    assert.equal(idx.where, undefined);
    assert.equal(idx.columns.length, 1);
    const expr = idx.columns[0];
    assert.ok(is(expr, SQL));
    assert.equal(sqlText(expr), 'lower("users"."email")');
    assert.equal(models.users.email.isUnique, false, "uniqueness comes from the lower() index only");
  });

  it("nullable columns are exactly the ER's nullable columns", () => {
    const expected: Record<string, string[]> = {
      users: ["email_verified_at", "disabled_at"],
      profiles: ["phone", "avatar_url"],
      doctors: [],
      doctor_schedules: [],
      doctor_unavailability: ["reason", "start_time", "end_time", "requested_by", "decided_by", "decided_at", "decision_note"],
      patients: ["profile_id", "email", "address", "medical_notes"],
      appointments: ["reason", "notes", "rescheduled_from"],
      // Plan 70c (sql/011): user_input became nullable; the decision columns and the token hash are new.
      ai_actions: ["doctor_id", "related_patient_id", "related_appointment_id", "user_input", "decided_by", "decided_at", "decision_note", "draft_token_hash"],
      action_history: ["ai_action_id", "change_request_id", "approved_by", "appointment_id", "before_state"],
      notifications: ["related_appointment_id", "related_ai_action_id", "related_change_request_id", "related_absence_id"],
      refresh_tokens: ["revoked_at", "replaced_by_id"],
      password_reset_tokens: ["used_at"],
      email_verification_tokens: ["used_at"],
      ai_summary_requests: ["completed_at"],
      prescriptions: [],
      prescription_items: ["instructions"],
      medical_records: ["record_date"],
      patient_favourite_doctors: [],
      appointment_change_requests: [
        "absence_id",
        "suggested_date",
        "suggested_start_time",
        "reviewer_id",
        "review_started_at",
        "proposed_doctor_id",
        "proposed_date",
        "proposed_start_time",
        "proposed_end_time",
        "proposed_by",
        "proposed_at",
        "patient_response_by",
        "patient_response_at",
        "confirmation_method",
        "decided_by",
        "decided_at",
        "decision_note",
        "result_appointment_id",
      ],
      change_request_events: ["change_request_id", "absence_id", "from_status", "note", "details"],
      // Plan 70c: the generated columns are null when there is no last_reply.
      ai_conversations: ["intent", "last_client_message_id", "last_reply", "last_reply_template", "last_reply_kind"],
      ai_requests: ["conversation_id", "profile_id", "provider", "model", "input_tokens", "output_tokens", "latency_ms", "completed_at"],
      // Plan 82: an unknown email has no account; events outlive a removed account.
      security_events: ["actor_id", "target_id"],
    };
    for (const table of tables) {
      const nullable = columns(table)
        .filter((c) => !c.notNull)
        .map((c) => c.name);
      assert.deepEqual(nullable, expected[getTableName(table)], getTableName(table));
    }
  });

  it("defaults are exactly the ER's defaults", () => {
    const uuid = "sql:gen_random_uuid()";
    const now = "sql:now()";
    const expected: Record<string, Record<string, string>> = {
      users: { id: uuid, token_version: "0", created_at: now, updated_at: now },
      profiles: { language_preference: '"en"', created_at: now, updated_at: now },
      doctors: { id: uuid, is_active: "true", created_at: now, updated_at: now },
      doctor_schedules: {
        id: uuid,
        slot_duration_minutes: "30",
        is_active: "true",
        created_at: now,
        updated_at: now,
      },
      doctor_unavailability: { id: uuid, kind: '"leave"', status: '"approved"', created_at: now, updated_at: now },
      patients: { id: uuid, created_at: now, updated_at: now },
      appointments: { id: uuid, status: '"scheduled"', created_at: now, updated_at: now },
      ai_actions: { id: uuid, status: '"pending"', created_at: now, updated_at: now },
      action_history: { id: uuid, executed_at: now, created_at: now },
      notifications: { id: uuid, is_read: "false", created_at: now },
      refresh_tokens: { id: uuid, family_id: uuid, created_at: now },
      password_reset_tokens: { id: uuid, created_at: now },
      email_verification_tokens: { id: uuid, created_at: now },
      ai_summary_requests: { id: uuid, status: '"requested"', created_at: now },
      prescriptions: { id: uuid, saved_at: now, created_at: now, updated_at: now },
      prescription_items: { id: uuid, created_at: now },
      medical_records: { id: uuid, status: '"pending"', created_at: now, updated_at: now },
      patient_favourite_doctors: { id: uuid, created_at: now },
      appointment_change_requests: { id: uuid, is_emergency: "false", status: '"pending"', created_at: now, updated_at: now },
      change_request_events: { id: uuid, created_at: now },
      ai_conversations: { id: uuid, step: '"idle"', state: "{}", version: "0", created_at: now, updated_at: now },
      ai_requests: { id: uuid, rounds: "0", tools: "[]", retries: "0", outcome: '"in_progress"', created_at: now },
      security_events: { id: uuid, created_at: now },
    };
    for (const table of tables) {
      const actual: Record<string, string> = {};
      for (const c of columns(table)) {
        const d = defaultOf(c);
        if (d !== undefined) actual[c.name] = d;
      }
      assert.deepEqual(actual, expected[getTableName(table)], getTableName(table));
    }

    assert.equal(models.profiles.id.hasDefault, false);

    assert.equal(models.aiActions.expiresAt.hasDefault, false);

    assert.equal(models.refreshTokens.expiresAt.hasDefault, false);
    assert.equal(models.passwordResetTokens.expiresAt.hasDefault, false);
    assert.equal(models.emailVerificationTokens.expiresAt.hasDefault, false);
  });

  it("has the ER check constraints (six, plus the 39a AI-card check, the 39e audit status check, the 48a item checks and the 49a record checks)", () => {
    const checks = tables.flatMap((t) =>
      getTableConfig(t).checks.map((c) => [c.name, sqlText(c.value)] as const),
    );
    assert.deepEqual(checks, [
      ["doctors_experience_years_check", '"doctors"."experience_years" >= 0'],
      ["doctors_consultation_fee_check", '"doctors"."consultation_fee" > 0'],
      ["doctor_schedules_day_of_week_check", '"doctor_schedules"."day_of_week" between 0 and 6'],
      ["doctor_schedules_time_order_check", '"doctor_schedules"."end_time" > "doctor_schedules"."start_time"'],
      [
        "doctor_unavailability_date_order_check",
        '"doctor_unavailability"."end_date" >= "doctor_unavailability"."start_date"',
      ],
      // Plan 55 (sql/010): times both-or-neither on one date, leave is whole days, decisions, note length.
      [
        "doctor_unavailability_times_check",
        '("doctor_unavailability"."start_time" is null) = ("doctor_unavailability"."end_time" is null) and ("doctor_unavailability"."start_time" is null or ("doctor_unavailability"."end_time" > "doctor_unavailability"."start_time" and "doctor_unavailability"."start_date" = "doctor_unavailability"."end_date"))',
      ],
      [
        "doctor_unavailability_kind_times_check",
        `("doctor_unavailability"."kind" = 'leave' and "doctor_unavailability"."start_time" is null) or ("doctor_unavailability"."kind" = 'blocked_time' and "doctor_unavailability"."start_time" is not null) or "doctor_unavailability"."kind" = 'emergency'`,
      ],
      [
        "doctor_unavailability_decided_check",
        `("doctor_unavailability"."status" = 'pending' and "doctor_unavailability"."decided_at" is null) or "doctor_unavailability"."status" = 'approved' or ("doctor_unavailability"."status" in ('rejected', 'withdrawn') and "doctor_unavailability"."decided_at" is not null)`,
      ],
      [
        "doctor_unavailability_note_length_check",
        '"doctor_unavailability"."decision_note" is null or char_length("doctor_unavailability"."decision_note") <= 500',
      ],
      ["appointments_time_order_check", '"appointments"."end_time" > "appointments"."start_time"'],
      // Plan 39a (sql/004): AI cards carry booking actions only.
      ["ai_actions_booking_actions_only", `"ai_actions"."action_type" in ('book', 'reschedule', 'cancel')`],
      // Plan 70c (sql/011): decided by and at together; the reject note's length.
      ["ai_actions_decided_check", '("ai_actions"."decided_by" is null) = ("ai_actions"."decided_at" is null)'],
      ["ai_actions_decision_note_length_check", '"ai_actions"."decision_note" is null or char_length("ai_actions"."decision_note") <= 500'],
      // Plan 39e (sql/006): the summary audit outcome.
      [
        "ai_summary_requests_status_check",
        `"ai_summary_requests"."status" in ('requested', 'ok', 'failed', 'unavailable')`,
      ],
      // Plan 48a (sql/007): item position and field lengths (the server also validates them).
      ["prescription_items_position_check", '"prescription_items"."position" between 0 and 19'],
      ["prescription_items_medicine_check", 'char_length(btrim("prescription_items"."medicine")) between 1 and 120'],
      ["prescription_items_dose_check", 'char_length(btrim("prescription_items"."dose")) between 1 and 120'],
      ["prescription_items_frequency_check", 'char_length(btrim("prescription_items"."frequency")) between 1 and 120'],
      ["prescription_items_duration_check", 'char_length(btrim("prescription_items"."duration")) between 1 and 120'],
      [
        "prescription_items_instructions_check",
        '"prescription_items"."instructions" is null or char_length(btrim("prescription_items"."instructions")) between 1 and 500',
      ],
      // Plan 49a (sql/008): record fields, the three allowed file types, 10 MB, and safe storage keys.
      ["medical_records_title_check", 'char_length(btrim("medical_records"."title")) between 1 and 120'],
      [
        "medical_records_record_date_check",
        `"medical_records"."record_date" is null or "medical_records"."record_date" >= date '1900-01-01'`,
      ],
      ["medical_records_file_name_check", 'char_length(btrim("medical_records"."file_name")) between 1 and 255'],
      [
        "medical_records_mime_type_check",
        `"medical_records"."mime_type" in ('application/pdf', 'image/jpeg', 'image/png')`,
      ],
      ["medical_records_size_bytes_check", '"medical_records"."size_bytes" between 1 and 10485760'],
      [
        "medical_records_storage_key_check",
        `char_length("medical_records"."storage_key") between 1 and 200 and position('..' in "medical_records"."storage_key") = 0 and left("medical_records"."storage_key", 1) <> '/'`,
      ],
      // Plan 55 (sql/010): lengths, a time needs a date, complete review/proposal/response groups,
      // what each status requires, and decided exactly when final.
      ["change_requests_reason_length_check", 'char_length("appointment_change_requests"."reason") between 1 and 500'],
      ["change_requests_note_length_check", '"appointment_change_requests"."decision_note" is null or char_length("appointment_change_requests"."decision_note") <= 500'],
      ["change_requests_suggested_time_check", '"appointment_change_requests"."suggested_start_time" is null or "appointment_change_requests"."suggested_date" is not null'],
      ["change_requests_review_check", 'num_nulls("appointment_change_requests"."reviewer_id", "appointment_change_requests"."review_started_at") in (0, 2)'],
      [
        "change_requests_proposal_complete_check",
        'num_nulls("appointment_change_requests"."proposed_doctor_id", "appointment_change_requests"."proposed_date", "appointment_change_requests"."proposed_start_time", "appointment_change_requests"."proposed_end_time", "appointment_change_requests"."proposed_by", "appointment_change_requests"."proposed_at") in (0, 6)',
      ],
      ["change_requests_proposal_time_check", '"appointment_change_requests"."proposed_end_time" is null or "appointment_change_requests"."proposed_end_time" > "appointment_change_requests"."proposed_start_time"'],
      [
        "change_requests_proposal_status_check",
        `("appointment_change_requests"."proposed_doctor_id" is not null) = ("appointment_change_requests"."status" in ('awaiting_patient_confirmation', 'approved'))`,
      ],
      ["change_requests_response_status_check", `("appointment_change_requests"."patient_response_at" is not null) = ("appointment_change_requests"."status" = 'approved')`],
      ["change_requests_approved_check", `"appointment_change_requests"."status" <> 'approved' or "appointment_change_requests"."result_appointment_id" is not null`],
      [
        "change_requests_response_check",
        `num_nulls("appointment_change_requests"."patient_response_by", "appointment_change_requests"."patient_response_at", "appointment_change_requests"."confirmation_method") in (0, 3) and ("appointment_change_requests"."confirmation_method" is null or "appointment_change_requests"."confirmation_method" in ('in_app', 'phone'))`,
      ],
      ["change_requests_decided_check", `("appointment_change_requests"."status" in ('approved', 'rejected', 'withdrawn')) = ("appointment_change_requests"."decided_at" is not null)`],
      // Plan 55: an event is about exactly one request or one absence.
      ["change_request_events_target_check", 'num_nonnulls("change_request_events"."change_request_id", "change_request_events"."absence_id") = 1'],
      ["change_request_events_note_length_check", '"change_request_events"."note" is null or char_length("change_request_events"."note") <= 500'],
      // Plan 70c: the models mirror the simple checks; the full set (and the last_reply check) lives in sql/011.
      ["ai_conversations_surface_check", `"ai_conversations"."surface" in ('staff', 'doctor', 'patient')`],
      ["ai_conversations_version_check", '"ai_conversations"."version" >= 0'],
      ["ai_requests_rounds_check", '"ai_requests"."rounds" between 0 and 8'],
      // Plan 82 (sql/012): the events that are kept.
      [
        "security_events_event_check",
        `"security_events"."event" in (${models.STORED_SECURITY_EVENTS.map((e) => `'${e}'`).join(", ")})`,
      ],
    ]);
  });

  it("has exactly the approved unique constraints", () => {
    const single = tables.flatMap((t) =>
      columns(t)
        .filter((c) => c.isUnique)
        .map((c) => `${getTableName(t)}.${c.name}:${c.uniqueName}`),
    );
    assert.deepEqual(single, [
      "profiles.phone:profiles_phone_unique",
      "doctors.profile_id:doctors_profile_id_unique",
      "patients.profile_id:patients_profile_id_unique",
      "appointments.rescheduled_from:appointments_rescheduled_from_unique",
      "action_history.ai_action_id:action_history_ai_action_id_unique",
      // Plan 55: one history row per approved change request.
      "action_history.change_request_id:action_history_change_request_id_unique",
      "refresh_tokens.token_hash:refresh_tokens_token_hash_unique",
      "password_reset_tokens.token_hash:password_reset_tokens_token_hash_unique",
      "email_verification_tokens.token_hash:email_verification_tokens_token_hash_unique",
      // Plan 48a: at most one prescription per appointment.
      "prescriptions.appointment_id:prescriptions_appointment_id_unique",
      // Plan 49a: each stored file has one record.
      "medical_records.storage_key:medical_records_storage_key_unique",
    ]);

    const composite = tables.flatMap((t) =>
      getTableConfig(t).uniqueConstraints.map(
        (u) => `${getTableName(t)}:${u.getName()}(${u.columns.map((c) => c.name).join(",")})`,
      ),
    );
    assert.deepEqual(composite, [
      "doctor_schedules:doctor_schedules_doctor_day_start_unique(doctor_id,day_of_week,start_time)",
      // Plan 70c (sql/011): one card per draft token.
      "ai_actions:ai_actions_draft_token_hash_unique(draft_token_hash)",
      "prescription_items:prescription_items_position_unique(prescription_id,position)",
      "patient_favourite_doctors:patient_favourite_doctors_unique(patient_id,doctor_id)",
      "ai_conversations:ai_conversations_one_per_surface(profile_id,surface)",
      "ai_requests:ai_requests_conversation_message_unique(conversation_id,client_message_id)",
    ]);

    const uniqueIndexes = tables.flatMap((t) =>
      getTableConfig(t)
        .indexes.filter((i) => i.config.unique)
        .map((i) => i.config.name),
    );
    assert.deepEqual(uniqueIndexes, [
      "users_email_lower_unique",
      "unique_active_doctor_slot",
      "one_open_change_request",
      "change_request_slot_hold",
    ]);
  });

  it("reschedule link is optional one-to-one", () => {
    assert.equal(models.appointments.rescheduledFrom.notNull, false);
    assert.equal(models.appointments.rescheduledFrom.isUnique, true);
    assert.deepEqual(fk(models.appointments, "rescheduled_from"), {
      target: "appointments.id",
      onDelete: "no action",
    });
  });

  it("uses CASCADE only where approved, RESTRICT where documented, NO ACTION elsewhere", () => {
    const expected: Array<[PgTable, string, string, string]> = [
      [models.profiles, "id", "users.id", "cascade"],
      [models.doctors, "profile_id", "profiles.id", "no action"],
      [models.doctorSchedules, "doctor_id", "doctors.id", "cascade"],
      [models.doctorUnavailability, "doctor_id", "doctors.id", "cascade"],
      // Plan 55: who asked for time off and who decided it.
      [models.doctorUnavailability, "requested_by", "profiles.id", "no action"],
      [models.doctorUnavailability, "decided_by", "profiles.id", "no action"],
      [models.patients, "profile_id", "profiles.id", "no action"],
      [models.appointments, "patient_id", "patients.id", "restrict"],
      [models.appointments, "doctor_id", "doctors.id", "restrict"],
      [models.appointments, "booked_by", "profiles.id", "no action"],
      [models.appointments, "rescheduled_from", "appointments.id", "no action"],
      [models.aiActions, "requested_by", "profiles.id", "no action"],
      [models.aiActions, "doctor_id", "doctors.id", "no action"],
      [models.aiActions, "related_patient_id", "patients.id", "no action"],
      [models.aiActions, "related_appointment_id", "appointments.id", "no action"],
      [models.aiActions, "decided_by", "profiles.id", "no action"],
      [models.actionHistory, "ai_action_id", "ai_actions.id", "no action"],
      [models.actionHistory, "performed_by", "profiles.id", "no action"],
      [models.actionHistory, "approved_by", "profiles.id", "no action"],
      [models.actionHistory, "appointment_id", "appointments.id", "no action"],
      [models.notifications, "user_id", "profiles.id", "no action"],
      [models.notifications, "related_appointment_id", "appointments.id", "no action"],
      [models.notifications, "related_ai_action_id", "ai_actions.id", "no action"],
      [models.notifications, "related_change_request_id", "appointment_change_requests.id", "no action"],
      [models.notifications, "related_absence_id", "doctor_unavailability.id", "no action"],
      [models.actionHistory, "change_request_id", "appointment_change_requests.id", "no action"],
      [models.refreshTokens, "user_id", "users.id", "cascade"],
      [models.refreshTokens, "replaced_by_id", "refresh_tokens.id", "no action"],
      [models.passwordResetTokens, "user_id", "users.id", "cascade"],
      [models.emailVerificationTokens, "user_id", "users.id", "cascade"],
      // Plan 39e: audit rows keep their links (no cascade; the server never deletes them).
      [models.aiSummaryRequests, "requested_by", "profiles.id", "no action"],
      [models.aiSummaryRequests, "patient_id", "patients.id", "no action"],
      // Plan 48a: a prescribed appointment can't be deleted; items go with their prescription.
      [models.prescriptions, "appointment_id", "appointments.id", "restrict"],
      [models.prescriptionItems, "prescription_id", "prescriptions.id", "cascade"],
      // Plan 49a: a patient with records can't be deleted; the uploader link is kept.
      [models.medicalRecords, "patient_id", "patients.id", "restrict"],
      [models.medicalRecords, "uploaded_by", "profiles.id", "no action"],
      // Plan 54: a favourite is a preference; it goes with its patient or doctor.
      [models.patientFavouriteDoctors, "patient_id", "patients.id", "cascade"],
      [models.patientFavouriteDoctors, "doctor_id", "doctors.id", "cascade"],
      // Plan 55: a request is an audit record. Its appointment and doctor can't be deleted under it.
      [models.appointmentChangeRequests, "appointment_id", "appointments.id", "restrict"],
      [models.appointmentChangeRequests, "doctor_id", "doctors.id", "restrict"],
      [models.appointmentChangeRequests, "requested_by", "profiles.id", "no action"],
      [models.appointmentChangeRequests, "absence_id", "doctor_unavailability.id", "no action"],
      [models.appointmentChangeRequests, "reviewer_id", "profiles.id", "no action"],
      [models.appointmentChangeRequests, "proposed_doctor_id", "doctors.id", "no action"],
      [models.appointmentChangeRequests, "proposed_by", "profiles.id", "no action"],
      [models.appointmentChangeRequests, "patient_response_by", "profiles.id", "no action"],
      [models.appointmentChangeRequests, "decided_by", "profiles.id", "no action"],
      [models.appointmentChangeRequests, "result_appointment_id", "appointments.id", "no action"],
      // Plan 55: audit events keep their links (insert-only; nothing is deleted under them).
      [models.changeRequestEvents, "change_request_id", "appointment_change_requests.id", "no action"],
      [models.changeRequestEvents, "absence_id", "doctor_unavailability.id", "no action"],
      [models.changeRequestEvents, "actor_id", "profiles.id", "no action"],
      // Plan 70c: conversations go with their user; metrics outlive both, unlinked.
      [models.aiConversations, "profile_id", "profiles.id", "cascade"],
      [models.aiRequests, "conversation_id", "ai_conversations.id", "set null"],
      [models.aiRequests, "profile_id", "profiles.id", "set null"],
      [models.securityEvents, "actor_id", "users.id", "set null"],
      [models.securityEvents, "target_id", "users.id", "set null"],
    ];
    for (const [table, column, target, onDelete] of expected) {
      assert.deepEqual(fk(table, column), { target, onDelete }, `${getTableName(table)}.${column}`);
    }
    const total = tables.reduce((n, t) => n + getTableConfig(t).foreignKeys.length, 0);
    assert.equal(total, expected.length, "no undocumented foreign keys");
  });

  it("profiles.phone is optional, unique, with no separate phone index", () => {
    assert.equal(models.profiles.phone.isUnique, true);
    assert.equal(models.profiles.phone.notNull, false);
    assert.deepEqual(indexNames(models.profiles), ["idx_profiles_role"]);
  });

  it("partial index: one active booking per doctor slot", () => {
    const idx = index(models.appointments, "unique_active_doctor_slot");
    assert.equal(idx.unique, true);
    assert.deepEqual(
      idx.columns.map((c) => ("name" in c ? c.name : "?")),
      ["doctor_id", "appointment_date", "start_time"],
    );
    assert.ok(idx.where);
    assert.equal(sqlText(idx.where), `"appointments"."status" not in ('cancelled', 'rescheduled')`);

    for (const v of ["cancelled", "rescheduled"] as const) {
      assert.ok(models.appointmentStatus.enumValues.includes(v));
    }
  });

  it("partial index: unread notifications per user", () => {
    const idx = index(models.notifications, "idx_notifications_user_unread");
    assert.equal(idx.unique, false);
    assert.deepEqual(
      idx.columns.map((c) => ("name" in c ? c.name : "?")),
      ["user_id", "is_read"],
    );
    assert.ok(idx.where);
    assert.equal(sqlText(idx.where), '"notifications"."is_read" = false');
  });

  it("partial indexes: one open change request per appointment, and one hold per proposed slot (plan 55)", () => {
    const open = index(models.appointmentChangeRequests, "one_open_change_request");
    assert.equal(open.unique, true);
    assert.deepEqual(open.columns.map((c) => ("name" in c ? c.name : "?")), ["appointment_id"]);
    assert.ok(open.where);
    assert.equal(
      sqlText(open.where),
      `"appointment_change_requests"."status" in ('pending', 'under_review', 'awaiting_patient_confirmation')`,
    );
    assert.deepEqual([...models.OPEN_CHANGE_REQUEST_STATUSES], ["pending", "under_review", "awaiting_patient_confirmation"]);

    const hold = index(models.appointmentChangeRequests, "change_request_slot_hold");
    assert.equal(hold.unique, true);
    assert.deepEqual(hold.columns.map((c) => ("name" in c ? c.name : "?")), ["proposed_doctor_id", "proposed_date", "proposed_start_time"]);
    assert.ok(hold.where);
    assert.equal(sqlText(hold.where), `"appointment_change_requests"."status" = 'awaiting_patient_confirmation'`);
  });

  it("only the four documented indexes are partial", () => {
    const partial = tables.flatMap((t) =>
      getTableConfig(t)
        .indexes.filter((i) => i.config.where)
        .map((i) => i.config.name),
    );
    assert.deepEqual(partial, [
      "unique_active_doctor_slot",
      "idx_notifications_user_unread",
      "one_open_change_request",
      "change_request_slot_hold",
    ]);
  });

  it("uses date, time, timestamptz and numeric(10,2)", () => {
    assert.equal(models.appointments.appointmentDate.getSQLType(), "date");
    assert.equal(models.appointments.startTime.getSQLType(), "time");
    assert.equal(models.doctorSchedules.endTime.getSQLType(), "time");
    assert.equal(models.doctorUnavailability.startDate.getSQLType(), "date");
    assert.equal(models.patients.dateOfBirth.getSQLType(), "date");
    assert.equal(models.aiActions.expiresAt.getSQLType(), "timestamp with time zone");
    assert.equal(models.actionHistory.executedAt.getSQLType(), "timestamp with time zone");
    assert.equal(models.doctors.consultationFee.getSQLType(), "numeric(10, 2)");
  });

  it("keeps every ER index name", () => {
    assert.deepEqual(indexNames(models.doctors), ["idx_doctors_specialization", "idx_doctors_is_active"]);
    assert.deepEqual(indexNames(models.doctorSchedules), ["idx_schedules_doctor_day"]);
    assert.deepEqual(indexNames(models.doctorUnavailability), [
      "idx_unavailability_doctor_dates",
      "idx_unavailability_doctor_status_dates",
    ]);
    assert.deepEqual(indexNames(models.patients), ["idx_patients_phone", "idx_patients_name"]);
    assert.deepEqual(indexNames(models.appointments), [
      "unique_active_doctor_slot",
      "idx_appointments_patient",
      "idx_appointments_doctor_date",
      "idx_appointments_status",
      "idx_appointments_date",
    ]);
    assert.deepEqual(indexNames(models.aiActions), [
      "idx_ai_actions_status",
      "idx_ai_actions_requested_by",
      "idx_ai_actions_doctor",
    ]);
    assert.deepEqual(indexNames(models.actionHistory), ["idx_history_performed_by", "idx_history_executed_at"]);
    assert.deepEqual(indexNames(models.notifications), [
      "idx_notifications_user_unread",
      "idx_notifications_ai_action",
      "idx_notifications_change_request",
      "idx_notifications_absence",
    ]);
    assert.deepEqual(indexNames(models.refreshTokens), ["idx_refresh_tokens_user", "idx_refresh_tokens_family"]);
    assert.deepEqual(indexNames(models.passwordResetTokens), ["idx_password_reset_tokens_user"]);
    assert.deepEqual(indexNames(models.emailVerificationTokens), ["idx_email_verification_tokens_user"]);
    // Plan 48a: the two unique constraints serve the lookups; no extra indexes.
    assert.deepEqual(indexNames(models.prescriptions), []);
    assert.deepEqual(indexNames(models.prescriptionItems), []);
    // Plan 49a: the patient's list, newest first.
    assert.deepEqual(indexNames(models.medicalRecords), ["medical_records_patient_created_idx"]);
    // Plan 55: the pending guard, the admin queue (by status, oldest first) and the doctor's own list.
    assert.deepEqual(indexNames(models.appointmentChangeRequests), [
      "one_open_change_request",
      "change_request_slot_hold",
      "idx_change_requests_status_created",
      "idx_change_requests_doctor_created",
      "idx_change_requests_absence",
    ]);
    assert.deepEqual(indexNames(models.changeRequestEvents), [
      "idx_change_request_events_request",
      "idx_change_request_events_absence",
    ]);
  });

  describe("relations", () => {
    const { tables: config, tableNamesMap } = extractTablesRelationalConfig(models, createTableRelationsHelpers);

    it("every relation resolves to real columns", () => {
      let count = 0;
      for (const table of Object.values(config)) {
        for (const relation of Object.values(table.relations)) {
          const { fields, references } = normalizeRelation(config, tableNamesMap, relation);
          assert.ok(fields.length > 0 && fields.length === references.length, relation.fieldName);
          count++;
        }
      }
      assert.equal(count, 89);
    });

    it("every 'one' relation with fields matches a declared foreign key", () => {
      const declared = new Set(
        tables.flatMap((t) =>
          getTableConfig(t).foreignKeys.map((f) => {
            const r = f.reference();
            return `${getTableName(t)}.${r.columns[0]!.name}->${getTableName(r.foreignTable)}.${r.foreignColumns[0]!.name}`;
          }),
        ),
      );
      for (const table of Object.values(config)) {
        for (const relation of Object.values(table.relations)) {
          const cfg = (relation as { config?: { fields?: PgColumn[]; references?: PgColumn[] } }).config;
          if (!cfg?.fields || !cfg.references) continue;
          const key = `${getTableName(relation.sourceTable as PgTable)}.${cfg.fields[0]!.name}->${getTableName(relation.referencedTable as PgTable)}.${cfg.references[0]!.name}`;
          assert.ok(declared.has(key), `${relation.fieldName}: ${key}`);
        }
      }
    });

    it("appointments has rescheduledFrom and no rescheduledTo", () => {
      const rel = config.appointments!.relations;
      assert.ok(rel.rescheduledFrom);
      assert.equal(rel.rescheduledTo, undefined);
      const { fields, references } = normalizeRelation(config, tableNamesMap, rel.rescheduledFrom);
      assert.deepEqual(
        [fields[0]!.name, references[0]!.name],
        ["rescheduled_from", "id"],
      );
    });

    it("action_history has one-to-one aiAction and two named profile links", () => {
      const rel = config.actionHistory!.relations;
      assert.equal(rel.performedBy!.relationName, "history_performed_by");
      assert.equal(rel.approvedBy!.relationName, "history_approved_by");
      const aiActionSide = config.aiActions!.relations.history!;
      assert.equal(aiActionSide.constructor.name, "One");
    });
  });
});

type RequiredKeys<T> = { [K in keyof T]-?: object extends Pick<T, K> ? never : K }[keyof T];
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>() => undefined as unknown as T;

assertType<
  Equal<
    RequiredKeys<models.NewAppointment>,
    "patientId" | "doctorId" | "appointmentDate" | "startTime" | "endTime" | "bookedBy"
  >
>();
assertType<Equal<RequiredKeys<models.NewUser>, "email" | "passwordHash">>();
assertType<Equal<RequiredKeys<models.NewRefreshToken>, "userId" | "tokenHash" | "expiresAt">>();
assertType<Equal<RequiredKeys<models.NewPasswordResetToken>, "userId" | "tokenHash" | "expiresAt">>();
assertType<Equal<models.Profile["phone"], string | null>>();
assertType<Equal<models.Doctor["consultationFee"], string>>();
assertType<Equal<models.Appointment["appointmentDate"], string>>();
assertType<Equal<models.Appointment["rescheduledFrom"], string | null>>();
assertType<Equal<models.AiAction["expiresAt"], Date>>();
assertType<Equal<RequiredKeys<models.NewPrescription>, "appointmentId">>();
assertType<
  Equal<
    RequiredKeys<models.NewPrescriptionItem>,
    "prescriptionId" | "position" | "medicine" | "dose" | "frequency" | "duration"
  >
>();
assertType<Equal<models.PrescriptionItem["instructions"], string | null>>();
assertType<
  Equal<
    RequiredKeys<models.NewMedicalRecord>,
    "patientId" | "uploadedBy" | "title" | "recordType" | "fileName" | "mimeType" | "sizeBytes" | "storageKey"
  >
>();
assertType<Equal<models.MedicalRecord["recordDate"], string | null>>();
assertType<Equal<RequiredKeys<models.NewAppointmentChangeRequest>, "appointmentId" | "doctorId" | "requestedBy" | "kind" | "reason">>();
assertType<Equal<RequiredKeys<models.NewChangeRequestEvent>, "actorId" | "actorRole" | "toStatus">>();
assertType<Equal<RequiredKeys<models.NewDoctorUnavailability>, "doctorId" | "startDate" | "endDate">>();
assertType<Equal<models.AppointmentChangeRequest["decidedAt"], Date | null>>();
assertType<
  Equal<
    RequiredKeys<models.NewAiAction>,
    "actionType" | "requestedBy" | "payload" | "aiSummary" | "expiresAt"
  >
>();
