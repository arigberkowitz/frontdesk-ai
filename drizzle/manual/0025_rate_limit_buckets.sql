-- Shared brute-force limiter for the staff edit code, the trial access code and
-- the comp code (src/lib/rate-limit-shared.ts). The old limiter counted in
-- memory per serverless instance, so an attacker spread across cold starts saw
-- almost no limit. One row per throttle key; an atomic upsert counts attempts
-- across every instance. Additive, idempotent, safe live. The code falls back
-- to the in-memory limiter (with a warning in the logs) until this has run, so
-- apply it before or with the deploy; there is no ordering hazard either way.
CREATE TABLE IF NOT EXISTS "rate_limit_buckets" (
  "key" text PRIMARY KEY NOT NULL,
  "count" integer DEFAULT 0 NOT NULL,
  "reset_at" timestamp with time zone NOT NULL
);
CREATE INDEX IF NOT EXISTS "rate_limit_buckets_reset_at_idx" ON "rate_limit_buckets" ("reset_at");
