-- =============================================================================================
-- 003 — PROPOSAL: database-level protection against OVERLAPPING active appointments
--
-- STATUS: NOT APPLIED. Do not run without explicit approval (AGENTS.md: ask before changing the
-- schema once real data exists). Written for prompts/25 revision 2, decision of 2026-12-01.
--
-- Why
--   unique_active_doctor_slot (002) blocks two active rows with the SAME doctor, date and start
--   time. It does not block 10:00–10:30 next to 10:15–10:45. Today that can only happen if one
--   doctor's weekly-hours blocks on the same day use different slot lengths, or a future writer
--   skips appointments.writer.ts. The API itself is already safe: every write takes the doctor-day
--   advisory lock and rechecks with computeFreeSlots, which rejects any overlap.
--   This constraint makes the database itself refuse overlaps, whoever writes.
--
-- What it does
--   btree_gist lets one GiST exclusion constraint combine "same doctor" (=) with "time ranges
--   overlap" (&&). Ranges are half-open [start, end), so 10:00–10:30 and 10:30–11:00 do not clash.
--   Only active rows count, exactly like unique_active_doctor_slot.
--
-- Run order (in the Supabase SQL editor, as the schema owner, inside one transaction):
--   1. STEP 1 (read-only). It must return 0 rows; if not, those rows must be resolved first.
--   2. STEP 2.
--   3. Then update backend/src/models/appointments.ts and the ER doc to record the constraint, and map
--      SQLSTATE 23P01 (exclusion_violation) on "appointments_no_active_overlap" to SLOT_NOT_AVAILABLE
--      in appointments.repository.ts insertAppointment (the same handling as the unique index).
--
-- Rollback: alter table public.appointments drop constraint appointments_no_active_overlap;
-- =============================================================================================

-- STEP 1 — read-only check: existing active rows that would violate the constraint.
select a.id as appointment_a, b.id as appointment_b, a.doctor_id, a.appointment_date,
       a.start_time as a_start, a.end_time as a_end, b.start_time as b_start, b.end_time as b_end
from public.appointments a
join public.appointments b
  on b.doctor_id = a.doctor_id
 and b.appointment_date = a.appointment_date
 and b.id > a.id
 and a.start_time < b.end_time
 and b.start_time < a.end_time
where a.status not in ('cancelled', 'rescheduled')
  and b.status not in ('cancelled', 'rescheduled');

-- STEP 2 — the change.
begin;

create extension if not exists btree_gist with schema extensions;

alter table public.appointments
  add constraint appointments_no_active_overlap
  exclude using gist (
    doctor_id with =,
    tsrange(appointment_date + start_time, appointment_date + end_time, '[)') with &&
  )
  where (status not in ('cancelled', 'rescheduled'));

commit;
