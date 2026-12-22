-- Milestone 1 review fix: an interrupted upload is resumed only by an upload that matches every byte
-- the interrupted attempt received, not just its first 64 KiB. These columns are written in the same
-- transaction as each chunk's rows, so they survive a crash.

-- AlterTable
ALTER TABLE "ingestion_batches" ADD COLUMN     "received_bytes" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "received_sha256" CHAR(64);

-- Hand-written checks (Prisma cannot express them).
ALTER TABLE "ingestion_batches" ADD CONSTRAINT "ingestion_batches_received_check" CHECK (
  "received_bytes" >= 0
  AND ("received_sha256" IS NULL OR "received_sha256" ~ '^[0-9a-f]{64}$')
  AND ("received_bytes" = 0 OR "received_sha256" IS NOT NULL)
);
