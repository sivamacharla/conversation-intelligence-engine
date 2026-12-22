-- Milestone 2: analysis runs (taxonomies, topics, extractions with evidence), LLM call metadata,
-- evaluation results and the transactional outbox.

-- CreateEnum
CREATE TYPE "TaxonomyStatus" AS ENUM ('active', 'retired');

-- CreateEnum
CREATE TYPE "ExtractionStatus" AS ENUM ('accepted', 'needs_review');

-- AlterTable
ALTER TABLE "agent_runs" ADD COLUMN     "cancel_requested_at" TIMESTAMPTZ(3),
ADD COLUMN     "llm_requests" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "llm_tokens" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "summary" JSONB;

-- CreateTable
CREATE TABLE "taxonomy_versions" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "run_id" UUID,
    "version" INTEGER NOT NULL,
    "status" "TaxonomyStatus" NOT NULL DEFAULT 'active',
    "source" VARCHAR(32) NOT NULL,
    "sample_size" INTEGER NOT NULL,
    "sample_coverage" DOUBLE PRECISION,
    "strata" JSONB NOT NULL DEFAULT '[]',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "taxonomy_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "topics" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "taxonomy_version_id" UUID NOT NULL,
    "key" VARCHAR(50) NOT NULL,
    "label" VARCHAR(80) NOT NULL,
    "description" VARCHAR(300) NOT NULL,
    "proposed_emerging" BOOLEAN NOT NULL DEFAULT false,
    "evidence" JSONB NOT NULL DEFAULT '[]',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "topics_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "extractions" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "taxonomy_version_id" UUID NOT NULL,
    "schema_version" VARCHAR(32) NOT NULL,
    "status" "ExtractionStatus" NOT NULL,
    "fields" JSONB NOT NULL,
    "confidence" DOUBLE PRECISION NOT NULL,
    "support" DOUBLE PRECISION NOT NULL,
    "rounds" INTEGER NOT NULL,
    "model_calls" INTEGER NOT NULL,
    "flags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "extractions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "evidence_spans" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "extraction_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "segment_id" UUID NOT NULL,
    "field" VARCHAR(32) NOT NULL,
    "start" INTEGER NOT NULL,
    "end" INTEGER NOT NULL,
    "quote" VARCHAR(1500) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "evidence_spans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "topic_assignments" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "extraction_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "topic_id" UUID NOT NULL,
    "rank" INTEGER NOT NULL,
    "confidence" DOUBLE PRECISION NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "topic_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "llm_calls" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "task_id" UUID,
    "purpose" VARCHAR(64) NOT NULL,
    "provider" VARCHAR(32) NOT NULL,
    "model" VARCHAR(128) NOT NULL,
    "status" VARCHAR(16) NOT NULL,
    "error_kind" VARCHAR(32),
    "input_tokens" INTEGER NOT NULL,
    "output_tokens" INTEGER NOT NULL,
    "estimated_usage" BOOLEAN NOT NULL,
    "latency_ms" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "llm_calls_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "evaluation_results" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "run_id" UUID,
    "suite" VARCHAR(64) NOT NULL,
    "metric" VARCHAR(64) NOT NULL,
    "value" DOUBLE PRECISION NOT NULL,
    "details" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "evaluation_results_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "topic" VARCHAR(64) NOT NULL,
    "payload" JSONB NOT NULL,
    "available_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" VARCHAR(200),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "taxonomy_versions_id_organization_id_key" ON "taxonomy_versions"("id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "taxonomy_versions_organization_id_version_key" ON "taxonomy_versions"("organization_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "taxonomy_versions_run_id_key" ON "taxonomy_versions"("run_id");

-- CreateIndex
CREATE UNIQUE INDEX "topics_id_organization_id_key" ON "topics"("id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "topics_taxonomy_version_id_key_key" ON "topics"("taxonomy_version_id", "key");

-- CreateIndex
CREATE INDEX "extractions_organization_id_conversation_id_created_at_idx" ON "extractions"("organization_id", "conversation_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "extractions_id_organization_id_key" ON "extractions"("id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "extractions_run_id_conversation_id_key" ON "extractions"("run_id", "conversation_id");

-- CreateIndex
CREATE INDEX "evidence_spans_extraction_id_idx" ON "evidence_spans"("extraction_id");

-- CreateIndex
CREATE INDEX "evidence_spans_organization_id_segment_id_idx" ON "evidence_spans"("organization_id", "segment_id");

-- CreateIndex
CREATE INDEX "topic_assignments_organization_id_topic_id_rank_idx" ON "topic_assignments"("organization_id", "topic_id", "rank");

-- CreateIndex
CREATE UNIQUE INDEX "topic_assignments_extraction_id_topic_id_key" ON "topic_assignments"("extraction_id", "topic_id");

-- CreateIndex
CREATE INDEX "llm_calls_run_id_created_at_idx" ON "llm_calls"("run_id", "created_at");

-- CreateIndex
CREATE INDEX "llm_calls_organization_id_created_at_idx" ON "llm_calls"("organization_id", "created_at");

-- CreateIndex
CREATE INDEX "evaluation_results_organization_id_suite_created_at_idx" ON "evaluation_results"("organization_id", "suite", "created_at");

-- CreateIndex
CREATE INDEX "outbox_events_published_at_available_at_idx" ON "outbox_events"("published_at", "available_at");

-- CreateIndex
CREATE UNIQUE INDEX "transcript_segments_id_organization_id_key" ON "transcript_segments"("id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "agent_tasks_id_organization_id_key" ON "agent_tasks"("id", "organization_id");

-- AddForeignKey
ALTER TABLE "taxonomy_versions" ADD CONSTRAINT "taxonomy_versions_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "taxonomy_versions" ADD CONSTRAINT "taxonomy_versions_run_id_organization_id_fkey" FOREIGN KEY ("run_id", "organization_id") REFERENCES "agent_runs"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "topics" ADD CONSTRAINT "topics_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "topics" ADD CONSTRAINT "topics_taxonomy_version_id_organization_id_fkey" FOREIGN KEY ("taxonomy_version_id", "organization_id") REFERENCES "taxonomy_versions"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_run_id_organization_id_fkey" FOREIGN KEY ("run_id", "organization_id") REFERENCES "agent_runs"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_conversation_id_organization_id_fkey" FOREIGN KEY ("conversation_id", "organization_id") REFERENCES "conversations"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_taxonomy_version_id_organization_id_fkey" FOREIGN KEY ("taxonomy_version_id", "organization_id") REFERENCES "taxonomy_versions"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evidence_spans" ADD CONSTRAINT "evidence_spans_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evidence_spans" ADD CONSTRAINT "evidence_spans_extraction_id_organization_id_fkey" FOREIGN KEY ("extraction_id", "organization_id") REFERENCES "extractions"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evidence_spans" ADD CONSTRAINT "evidence_spans_conversation_id_organization_id_fkey" FOREIGN KEY ("conversation_id", "organization_id") REFERENCES "conversations"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evidence_spans" ADD CONSTRAINT "evidence_spans_segment_id_organization_id_fkey" FOREIGN KEY ("segment_id", "organization_id") REFERENCES "transcript_segments"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "topic_assignments" ADD CONSTRAINT "topic_assignments_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "topic_assignments" ADD CONSTRAINT "topic_assignments_extraction_id_organization_id_fkey" FOREIGN KEY ("extraction_id", "organization_id") REFERENCES "extractions"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "topic_assignments" ADD CONSTRAINT "topic_assignments_conversation_id_organization_id_fkey" FOREIGN KEY ("conversation_id", "organization_id") REFERENCES "conversations"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "topic_assignments" ADD CONSTRAINT "topic_assignments_topic_id_organization_id_fkey" FOREIGN KEY ("topic_id", "organization_id") REFERENCES "topics"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "llm_calls" ADD CONSTRAINT "llm_calls_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "llm_calls" ADD CONSTRAINT "llm_calls_run_id_organization_id_fkey" FOREIGN KEY ("run_id", "organization_id") REFERENCES "agent_runs"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "llm_calls" ADD CONSTRAINT "llm_calls_task_id_organization_id_fkey" FOREIGN KEY ("task_id", "organization_id") REFERENCES "agent_tasks"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evaluation_results" ADD CONSTRAINT "evaluation_results_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evaluation_results" ADD CONSTRAINT "evaluation_results_run_id_organization_id_fkey" FOREIGN KEY ("run_id", "organization_id") REFERENCES "agent_runs"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Integrity checks Prisma cannot express.
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_llm_counters_check" CHECK ("llm_requests" >= 0 AND "llm_tokens" >= 0);
ALTER TABLE "taxonomy_versions" ADD CONSTRAINT "taxonomy_versions_values_check" CHECK (
  "version" > 0 AND "sample_size" >= 0 AND ("sample_coverage" IS NULL OR ("sample_coverage" >= 0 AND "sample_coverage" <= 1))
);
ALTER TABLE "topics" ADD CONSTRAINT "topics_key_check" CHECK ("key" ~ '^[a-z][a-z0-9_]{1,48}$');
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_values_check" CHECK (
  "confidence" >= 0 AND "confidence" <= 1 AND "support" >= 0 AND "support" <= 1 AND "rounds" >= 0 AND "model_calls" >= 0
);
-- Offsets are UTF-16 code units into transcript_segments.text; the quote must be non-empty.
ALTER TABLE "evidence_spans" ADD CONSTRAINT "evidence_spans_offsets_check" CHECK ("start" >= 0 AND "end" > "start" AND length("quote") > 0);
ALTER TABLE "topic_assignments" ADD CONSTRAINT "topic_assignments_values_check" CHECK ("rank" >= 0 AND "confidence" >= 0 AND "confidence" <= 1);
ALTER TABLE "llm_calls" ADD CONSTRAINT "llm_calls_values_check" CHECK (
  "status" IN ('succeeded', 'failed') AND "input_tokens" >= 0 AND "output_tokens" >= 0 AND "latency_ms" >= 0
);
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_attempts_check" CHECK ("attempts" >= 0);

-- The relay scans only unpublished events.
CREATE INDEX "outbox_events_unpublished_idx" ON "outbox_events" ("available_at") WHERE "published_at" IS NULL;
