-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "Role" AS ENUM ('admin', 'analyst', 'approver', 'viewer');

-- CreateEnum
CREATE TYPE "IngestionBatchStatus" AS ENUM ('received', 'processing', 'completed', 'completed_with_errors', 'failed');

-- CreateEnum
CREATE TYPE "InputFormat" AS ENUM ('csv', 'jsonl');

-- CreateEnum
CREATE TYPE "SpeakerRole" AS ENUM ('agent', 'customer', 'system', 'unknown');

-- CreateEnum
CREATE TYPE "AgentRunStatus" AS ENUM ('queued', 'running', 'succeeded', 'failed', 'cancelled');

-- CreateEnum
CREATE TYPE "AgentTaskStatus" AS ENUM ('pending', 'leased', 'running', 'succeeded', 'failed_retryable', 'failed_permanent', 'dead_lettered', 'cancelled', 'skipped');

-- CreateTable
CREATE TABLE "organizations" (
    "id" UUID NOT NULL,
    "slug" VARCHAR(64) NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "organizations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "email" VARCHAR(254) NOT NULL,
    "display_name" VARCHAR(200) NOT NULL,
    "is_demo" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memberships" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role" "Role" NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "memberships_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sessions" (
    "id" UUID NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "user_id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "revoked_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ingestion_batches" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "created_by_user_id" UUID,
    "status" "IngestionBatchStatus" NOT NULL DEFAULT 'received',
    "format" "InputFormat",
    "file_name" VARCHAR(255),
    "byte_size" INTEGER NOT NULL DEFAULT 0,
    "file_sha256" CHAR(64),
    "idempotency_key" VARCHAR(128),
    "total_rows" INTEGER NOT NULL DEFAULT 0,
    "accepted_count" INTEGER NOT NULL DEFAULT 0,
    "duplicate_count" INTEGER NOT NULL DEFAULT 0,
    "rejected_count" INTEGER NOT NULL DEFAULT 0,
    "segment_count" INTEGER NOT NULL DEFAULT 0,
    "redaction_counts" JSONB NOT NULL DEFAULT '{}',
    "error_code" VARCHAR(64),
    "error_message" VARCHAR(500),
    "schema_version" VARCHAR(32) NOT NULL,
    "parser_version" VARCHAR(32) NOT NULL,
    "redaction_version" VARCHAR(32) NOT NULL,
    "started_at" TIMESTAMPTZ(3),
    "completed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ingestion_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ingestion_rejections" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "row_number" INTEGER NOT NULL,
    "external_id" VARCHAR(128),
    "code" VARCHAR(64) NOT NULL,
    "field" VARCHAR(64),
    "message" VARCHAR(300) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ingestion_rejections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conversations" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "external_id" VARCHAR(128) NOT NULL,
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "source_timezone" VARCHAR(64),
    "product" VARCHAR(64),
    "region" VARCHAR(64),
    "team" VARCHAR(64),
    "channel" VARCHAR(64),
    "transcript_text" TEXT NOT NULL,
    "preview" VARCHAR(240) NOT NULL,
    "segment_count" INTEGER NOT NULL,
    "char_count" INTEGER NOT NULL,
    "content_hash" CHAR(64) NOT NULL,
    "redaction_counts" JSONB NOT NULL DEFAULT '{}',
    "redaction_version" VARCHAR(32) NOT NULL,
    "schema_version" VARCHAR(32) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "transcript_segments" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "segment_index" INTEGER NOT NULL,
    "speaker" "SpeakerRole" NOT NULL,
    "speaker_label" VARCHAR(32),
    "text" TEXT NOT NULL,
    "char_start" INTEGER NOT NULL,
    "char_end" INTEGER NOT NULL,
    "start_ms" INTEGER,
    "end_ms" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "transcript_segments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_runs" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "batch_id" UUID,
    "created_by_user_id" UUID,
    "kind" VARCHAR(64) NOT NULL,
    "status" "AgentRunStatus" NOT NULL DEFAULT 'queued',
    "idempotency_key" VARCHAR(128) NOT NULL,
    "config" JSONB NOT NULL DEFAULT '{}',
    "error_code" VARCHAR(64),
    "error_message" VARCHAR(500),
    "schema_version" VARCHAR(32) NOT NULL,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "agent_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_tasks" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "stage" VARCHAR(64) NOT NULL,
    "idempotency_key" VARCHAR(200) NOT NULL,
    "status" "AgentTaskStatus" NOT NULL DEFAULT 'pending',
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 3,
    "lease_owner" VARCHAR(128),
    "lease_expires_at" TIMESTAMPTZ(3),
    "input" JSONB,
    "output" JSONB,
    "error_class" VARCHAR(32),
    "error_code" VARCHAR(64),
    "error_message" VARCHAR(500),
    "schema_version" VARCHAR(32) NOT NULL,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "agent_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "organizations_slug_key" ON "organizations"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE INDEX "memberships_user_id_idx" ON "memberships"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "memberships_organization_id_user_id_key" ON "memberships"("organization_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "sessions_token_hash_key" ON "sessions"("token_hash");

-- CreateIndex
CREATE INDEX "sessions_user_id_idx" ON "sessions"("user_id");

-- CreateIndex
CREATE INDEX "sessions_organization_id_idx" ON "sessions"("organization_id");

-- CreateIndex
CREATE INDEX "ingestion_batches_organization_id_created_at_status_idx" ON "ingestion_batches"("organization_id", "created_at", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ingestion_batches_id_organization_id_key" ON "ingestion_batches"("id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "ingestion_batches_organization_id_idempotency_key_key" ON "ingestion_batches"("organization_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "ingestion_rejections_batch_id_row_number_idx" ON "ingestion_rejections"("batch_id", "row_number");

-- CreateIndex
CREATE INDEX "ingestion_rejections_organization_id_batch_id_idx" ON "ingestion_rejections"("organization_id", "batch_id");

-- CreateIndex
CREATE INDEX "conversations_organization_id_started_at_idx" ON "conversations"("organization_id", "started_at");

-- CreateIndex
CREATE INDEX "conversations_organization_id_product_started_at_idx" ON "conversations"("organization_id", "product", "started_at");

-- CreateIndex
CREATE INDEX "conversations_organization_id_batch_id_idx" ON "conversations"("organization_id", "batch_id");

-- CreateIndex
CREATE UNIQUE INDEX "conversations_organization_id_external_id_key" ON "conversations"("organization_id", "external_id");

-- CreateIndex
CREATE UNIQUE INDEX "conversations_id_organization_id_key" ON "conversations"("id", "organization_id");

-- CreateIndex
CREATE INDEX "transcript_segments_organization_id_conversation_id_idx" ON "transcript_segments"("organization_id", "conversation_id");

-- CreateIndex
CREATE UNIQUE INDEX "transcript_segments_conversation_id_segment_index_key" ON "transcript_segments"("conversation_id", "segment_index");

-- CreateIndex
CREATE INDEX "agent_runs_organization_id_created_at_status_idx" ON "agent_runs"("organization_id", "created_at", "status");

-- CreateIndex
CREATE UNIQUE INDEX "agent_runs_id_organization_id_key" ON "agent_runs"("id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "agent_runs_organization_id_idempotency_key_key" ON "agent_runs"("organization_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "agent_tasks_run_id_status_idx" ON "agent_tasks"("run_id", "status");

-- CreateIndex
CREATE INDEX "agent_tasks_organization_id_status_created_at_idx" ON "agent_tasks"("organization_id", "status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "agent_tasks_organization_id_idempotency_key_key" ON "agent_tasks"("organization_id", "idempotency_key");

-- AddForeignKey
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ingestion_batches" ADD CONSTRAINT "ingestion_batches_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ingestion_batches" ADD CONSTRAINT "ingestion_batches_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ingestion_rejections" ADD CONSTRAINT "ingestion_rejections_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ingestion_rejections" ADD CONSTRAINT "ingestion_rejections_batch_id_organization_id_fkey" FOREIGN KEY ("batch_id", "organization_id") REFERENCES "ingestion_batches"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_batch_id_organization_id_fkey" FOREIGN KEY ("batch_id", "organization_id") REFERENCES "ingestion_batches"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transcript_segments" ADD CONSTRAINT "transcript_segments_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transcript_segments" ADD CONSTRAINT "transcript_segments_conversation_id_organization_id_fkey" FOREIGN KEY ("conversation_id", "organization_id") REFERENCES "conversations"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "ingestion_batches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_run_id_organization_id_fkey" FOREIGN KEY ("run_id", "organization_id") REFERENCES "agent_runs"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Integrity rules that Prisma's schema language cannot express (hand-written).

ALTER TABLE "ingestion_batches" ADD CONSTRAINT "ingestion_batches_counts_check" CHECK (
  "byte_size" >= 0 AND "total_rows" >= 0 AND "accepted_count" >= 0 AND "duplicate_count" >= 0
  AND "rejected_count" >= 0 AND "segment_count" >= 0
  AND "accepted_count" + "duplicate_count" + "rejected_count" <= "total_rows"
);
ALTER TABLE "ingestion_batches" ADD CONSTRAINT "ingestion_batches_sha_check" CHECK ("file_sha256" IS NULL OR "file_sha256" ~ '^[0-9a-f]{64}$');

ALTER TABLE "ingestion_rejections" ADD CONSTRAINT "ingestion_rejections_row_check" CHECK ("row_number" >= 0);

ALTER TABLE "conversations" ADD CONSTRAINT "conversations_counts_check" CHECK ("segment_count" > 0 AND "char_count" >= 0);
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_hash_check" CHECK ("content_hash" ~ '^[0-9a-f]{64}$');

ALTER TABLE "transcript_segments" ADD CONSTRAINT "transcript_segments_offsets_check" CHECK (
  "segment_index" >= 0 AND "char_start" >= 0 AND "char_end" >= "char_start"
  AND ("start_ms" IS NULL OR "start_ms" >= 0) AND ("end_ms" IS NULL OR "start_ms" IS NULL OR "end_ms" >= "start_ms")
);

ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_attempts_check" CHECK (
  "max_attempts" BETWEEN 1 AND 20 AND "attempt" >= 0 AND "attempt" <= "max_attempts"
);
