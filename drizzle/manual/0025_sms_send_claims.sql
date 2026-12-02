-- SMS send claims: an atomic "this scheduled text was already taken" ledger, so
-- two overlapping/retried cron runs can never send the same text twice.
-- A sender INSERTs its key ON CONFLICT DO NOTHING before sending; only the run
-- that inserted the row sends.
--
-- Additive only, idempotent (safe to run twice), safe on a live database.
-- The code is FAIL-OPEN: until this table exists, scheduled texts send exactly
-- as they did before (just without the double-send protection), and an error
-- is logged ("sms_claim.unavailable").
-- Rows older than ~60 days are deleted by the daily /api/cron/retention job.

CREATE TABLE IF NOT EXISTS "sms_send_claims" (
  "key" text PRIMARY KEY NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX IF NOT EXISTS "sms_send_claims_created_idx"
  ON "sms_send_claims" ("created_at");
