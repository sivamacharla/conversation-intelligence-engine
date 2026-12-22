-- Phase 3 reliability (2026-12-22 audit): monetary budgets, verified topics, raw vs capped confidence,
-- per-call cost. Additive only: existing rows keep valid values through defaults.

-- Spend held or used by a run, in millionths of a USD (exact integer arithmetic).
ALTER TABLE "agent_runs" ADD COLUMN "llm_cost_micros" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_llm_cost_check" CHECK ("llm_cost_micros" >= 0);

-- extractions.confidence is now min(model confidence, verified support); the model's own number is kept apart.
ALTER TABLE "extractions" ADD COLUMN "model_confidence" DOUBLE PRECISION;
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_model_confidence_check" CHECK ("model_confidence" IS NULL OR ("model_confidence" >= 0 AND "model_confidence" <= 1));

-- Only a primary topic the critic passed is "accepted"; everything else needs review.
ALTER TABLE "topic_assignments" ADD COLUMN "review" VARCHAR(16) NOT NULL DEFAULT 'accepted';
ALTER TABLE "topic_assignments" ADD COLUMN "reasons" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "topic_assignments" ADD CONSTRAINT "topic_assignments_review_check" CHECK ("review" IN ('accepted', 'needs_review'));

-- Evidence for a topic assignment: field = 'topic' with the topic key.
ALTER TABLE "evidence_spans" ADD COLUMN "topic_key" VARCHAR(50);
ALTER TABLE "evidence_spans" ADD CONSTRAINT "evidence_spans_topic_check" CHECK (("field" = 'topic') = ("topic_key" IS NOT NULL));

-- Estimated cost of one provider request, when a price is configured for its model.
ALTER TABLE "llm_calls" ADD COLUMN "cost_micros" BIGINT;
ALTER TABLE "llm_calls" ADD CONSTRAINT "llm_calls_cost_check" CHECK ("cost_micros" IS NULL OR "cost_micros" >= 0);

-- Evidence must quote a segment of its own conversation. The validators already check this; the
-- database now refuses it too (defense in depth), next to the existing organization check.
CREATE UNIQUE INDEX "transcript_segments_id_conversation_id_key" ON "transcript_segments" ("id", "conversation_id");
ALTER TABLE "evidence_spans" ADD CONSTRAINT "evidence_spans_segment_conversation_fkey"
  FOREIGN KEY ("segment_id", "conversation_id") REFERENCES "transcript_segments" ("id", "conversation_id") ON DELETE CASCADE;
