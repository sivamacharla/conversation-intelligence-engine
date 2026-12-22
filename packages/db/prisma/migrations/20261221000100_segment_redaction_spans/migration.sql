-- Milestone 1 remediation (PD5, D11): store where the redactor put each mask, so literal
-- placeholder-shaped text ("[SSN]" typed by a customer) is distinguishable from a real mask.
-- NULL for segments ingested before spans were recorded.

-- AlterTable
ALTER TABLE "transcript_segments" ADD COLUMN     "redactions" JSONB;
