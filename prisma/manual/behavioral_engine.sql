-- Engine 02 behavioral queue + issue lifecycle (features/email/behavioral-*).
-- Apply with EITHER: psql "$DATABASE_URL" -f prisma/manual/behavioral_engine.sql
--              OR: npx prisma db push   (also regenerates the client)
-- Safe to re-run.

CREATE TABLE IF NOT EXISTS "behavioral_jobs" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid())::text,
  "kind" TEXT NOT NULL,
  "dedupe_key" TEXT,
  "payload" JSONB NOT NULL DEFAULT '{}',
  "status" TEXT NOT NULL DEFAULT 'queued',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "max_attempts" INTEGER NOT NULL DEFAULT 5,
  "available_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "locked_by" TEXT,
  "locked_at" TIMESTAMPTZ,
  "last_error" TEXT,
  "processed_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT "behavioral_jobs_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "behavioral_jobs_dedupe_key_key" ON "behavioral_jobs"("dedupe_key");
CREATE INDEX IF NOT EXISTS "idx_behavioral_jobs_due" ON "behavioral_jobs"("status", "available_at");
CREATE INDEX IF NOT EXISTS "idx_behavioral_jobs_kind" ON "behavioral_jobs"("kind", "status");

CREATE TABLE IF NOT EXISTS "behavioral_issues" (
  "id" TEXT NOT NULL DEFAULT (gen_random_uuid())::text,
  "issue_key" TEXT NOT NULL,
  "user_id" TEXT,
  "email" TEXT NOT NULL,
  "rule_id" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'open',
  "signals" JSONB NOT NULL DEFAULT '{}',
  "count" INTEGER NOT NULL DEFAULT 0,
  "first_seen_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "last_seen_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "notified_at" TIMESTAMPTZ,
  "resolved_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT "behavioral_issues_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "behavioral_issues_issue_key_key" ON "behavioral_issues"("issue_key");
CREATE INDEX IF NOT EXISTS "idx_behavioral_issues_status" ON "behavioral_issues"("status", "last_seen_at");
CREATE INDEX IF NOT EXISTS "idx_behavioral_issues_user" ON "behavioral_issues"("user_id");
