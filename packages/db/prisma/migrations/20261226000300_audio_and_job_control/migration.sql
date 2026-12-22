-- Uploaded recordings, transcribed by a worker. The raw transcript is never stored: only the redacted
-- conversation it becomes.
CREATE TABLE "audio_jobs" (
  "id" UUID NOT NULL,
  "organization_id" UUID NOT NULL,
  "user_id" UUID,
  "status" VARCHAR(16) NOT NULL,
  "file_name" VARCHAR(255),
  "format" VARCHAR(8) NOT NULL,
  "byte_size" BIGINT NOT NULL,
  "sha256" CHAR(64) NOT NULL,
  "duration_ms" INTEGER,
  "storage_path" VARCHAR(500) NOT NULL,
  "metadata" JSONB NOT NULL,
  "provider" VARCHAR(32),
  "model" VARCHAR(128),
  "conversation_id" UUID,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "lease_owner" VARCHAR(128),
  "lease_expires_at" TIMESTAMPTZ(3),
  "cancel_requested_at" TIMESTAMPTZ(3),
  "error_code" VARCHAR(64),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,
  "finished_at" TIMESTAMPTZ(3),
  CONSTRAINT "audio_jobs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "audio_jobs_values_check" CHECK ("status" IN ('queued', 'running', 'completed', 'failed', 'cancelled') AND "format" IN ('wav', 'mp3') AND "byte_size" > 0 AND "attempts" >= 0 AND "sha256" ~ '^[0-9a-f]{64}$' AND ("status" = 'running') = ("lease_owner" IS NOT NULL)),
  CONSTRAINT "audio_jobs_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "audio_jobs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "audio_jobs_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "audio_jobs_organization_id_created_at_idx" ON "audio_jobs"("organization_id", "created_at" DESC);
CREATE INDEX "audio_jobs_conversation_id_idx" ON "audio_jobs"("conversation_id");
-- The same recording is transcribed (and paid for) once per organization, unless it failed or was cancelled.
CREATE UNIQUE INDEX "audio_jobs_live_sha256_key" ON "audio_jobs"("organization_id", "sha256") WHERE "status" IN ('queued', 'running', 'completed');

-- What the transcription provider reported for a segment; null for text uploads.
ALTER TABLE "transcript_segments" ADD COLUMN "confidence" REAL, ADD COLUMN "overlaps" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "transcript_segments" ADD CONSTRAINT "transcript_segments_confidence_check" CHECK ("confidence" IS NULL OR ("confidence" >= 0 AND "confidence" <= 1));

-- Asynchronous uploads can be cancelled.
ALTER TABLE "ingestion_jobs" ADD COLUMN "cancel_requested_at" TIMESTAMPTZ(3);
ALTER TABLE "ingestion_jobs" DROP CONSTRAINT "ingestion_jobs_values_check";
ALTER TABLE "ingestion_jobs" ADD CONSTRAINT "ingestion_jobs_values_check" CHECK ("status" IN ('queued', 'running', 'completed', 'failed', 'cancelled') AND "byte_size" >= 0 AND "attempts" >= 0 AND "sha256" ~ '^[0-9a-f]{64}$');
