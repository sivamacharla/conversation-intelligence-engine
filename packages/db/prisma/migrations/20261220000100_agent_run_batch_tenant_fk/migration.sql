-- Agent runs may only reference an ingestion batch from the same organization.
-- DropForeignKey
ALTER TABLE "agent_runs" DROP CONSTRAINT "agent_runs_batch_id_fkey";

-- AddForeignKey
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_batch_id_organization_id_fkey" FOREIGN KEY ("batch_id", "organization_id") REFERENCES "ingestion_batches"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;
