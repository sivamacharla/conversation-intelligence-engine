-- Milestone 1 remediation (D1, D2, D6): leases for running batches, an early fingerprint of the
-- upload, and an auditable link from a recovery attempt to the failed batch it replaces.

-- AlterTable
ALTER TABLE "ingestion_batches" ADD COLUMN     "head_sha256" CHAR(64),
ADD COLUMN     "heartbeat_at" TIMESTAMPTZ(3),
ADD COLUMN     "retry_of_batch_id" UUID,
ADD COLUMN     "superseded_idempotency_key" VARCHAR(128);

-- CreateIndex
CREATE INDEX "ingestion_batches_status_heartbeat_at_idx" ON "ingestion_batches"("status", "heartbeat_at");

-- CreateIndex
CREATE UNIQUE INDEX "ingestion_batches_retry_of_batch_id_organization_id_key" ON "ingestion_batches"("retry_of_batch_id", "organization_id");

-- AddForeignKey
ALTER TABLE "ingestion_batches" ADD CONSTRAINT "ingestion_batches_retry_of_batch_id_organization_id_fkey" FOREIGN KEY ("retry_of_batch_id", "organization_id") REFERENCES "ingestion_batches"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Hand-written checks (Prisma cannot express them).
ALTER TABLE "ingestion_batches" ADD CONSTRAINT "ingestion_batches_head_sha_check" CHECK ("head_sha256" IS NULL OR "head_sha256" ~ '^[0-9a-f]{64}$');
ALTER TABLE "ingestion_batches" ADD CONSTRAINT "ingestion_batches_retry_check" CHECK ("retry_of_batch_id" IS NULL OR "retry_of_batch_id" <> "id");
