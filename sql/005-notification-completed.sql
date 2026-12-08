-- 005 — Notification type 'completed' (plan 39b).
-- Run once, as postgres, in the Supabase SQL Editor, BEFORE deploying the 39b backend.
-- Run 004-doctor-visit-status.sql first. Approved by you on 2026-12-04 (plan 39, Q5).
--
-- It only ADDS one enum value. Nothing is dropped, renamed or deleted, and no row changes.
-- Safe to run twice. Postgres can't easily remove an enum value, so check this before running it.
--
-- When a doctor marks a visit completed, the server saves a notification row of this type for the
-- patient ("Your appointment has been completed"), in the same transaction as the status change.

begin;

alter type public.notification_type add value if not exists 'completed';

commit;

-- Check (should list 'completed'):
--   select unnest(enum_range(null::public.notification_type));
