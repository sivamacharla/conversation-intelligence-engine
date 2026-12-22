-- Text search looks for a substring anywhere in the text, which no ordinary index can serve: every
-- search read the whole table. Trigram indexes can. pg_trgm is a trusted extension, so the database
-- owner can create it without superuser rights.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX "transcript_segments_text_trgm_idx" ON "transcript_segments" USING GIN ("text" gin_trgm_ops);
CREATE INDEX "conversations_transcript_text_trgm_idx" ON "conversations" USING GIN ("transcript_text" gin_trgm_ops);

-- "The newest extraction of each conversation within a taxonomy", the start of every analytics query.
CREATE INDEX "extractions_latest_idx" ON "extractions" ("organization_id", "taxonomy_version_id", "conversation_id", "created_at" DESC, "id" DESC);
