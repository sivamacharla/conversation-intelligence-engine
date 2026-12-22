-- Milestone 3: evidence-backed chat. A thread belongs to one user in one organization.

CREATE TABLE "chat_threads" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "chat_threads_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "chat_threads_id_organization_id_key" ON "chat_threads"("id", "organization_id");
CREATE INDEX "chat_threads_organization_id_user_id_updated_at_idx" ON "chat_threads"("organization_id", "user_id", "updated_at");
ALTER TABLE "chat_threads" ADD CONSTRAINT "chat_threads_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "chat_threads" ADD CONSTRAINT "chat_threads_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "chat_messages" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "thread_id" UUID NOT NULL,
    "role" VARCHAR(16) NOT NULL,
    "content" TEXT NOT NULL,
    "status" VARCHAR(32),
    -- Assistant messages: the tool calls run and the results shown (no SQL, no prompts).
    "tool_results" JSONB,
    "citations" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "flags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "provider" VARCHAR(32),
    "model" VARCHAR(128),
    "prompt_version" VARCHAR(64),
    "model_calls" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "chat_messages_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "chat_messages_id_organization_id_key" ON "chat_messages"("id", "organization_id");
CREATE INDEX "chat_messages_thread_id_created_at_idx" ON "chat_messages"("thread_id", "created_at");
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_thread_id_organization_id_fkey" FOREIGN KEY ("thread_id", "organization_id") REFERENCES "chat_threads"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_role_check" CHECK ("role" IN ('user', 'assistant'));
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_status_check" CHECK ("status" IS NULL OR "status" IN ('answered', 'insufficient_evidence', 'declined', 'failed'));
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_model_calls_check" CHECK ("model_calls" >= 0);

-- Milestone 3: insights, proposed actions, human approval, mock execution and an audit trail.

CREATE TABLE "insights" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "taxonomy_version_id" UUID NOT NULL,
    "kind" VARCHAR(32) NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "description" VARCHAR(1000) NOT NULL,
    "status" VARCHAR(16) NOT NULL,
    "basis" JSONB NOT NULL,
    "evidence" JSONB NOT NULL DEFAULT '[]',
    "dedupe_key" VARCHAR(200) NOT NULL,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "insights_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "insights_id_organization_id_key" ON "insights"("id", "organization_id");
CREATE UNIQUE INDEX "insights_organization_id_dedupe_key_key" ON "insights"("organization_id", "dedupe_key");
CREATE INDEX "insights_organization_id_created_at_idx" ON "insights"("organization_id", "created_at");
ALTER TABLE "insights" ADD CONSTRAINT "insights_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "insights" ADD CONSTRAINT "insights_taxonomy_version_id_organization_id_fkey" FOREIGN KEY ("taxonomy_version_id", "organization_id") REFERENCES "taxonomy_versions"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "insights" ADD CONSTRAINT "insights_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "insights" ADD CONSTRAINT "insights_values_check" CHECK ("kind" IN ('topic_rising', 'high_unresolved_rate') AND "status" IN ('confirmed', 'hypothesis'));

CREATE TABLE "action_proposals" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "insight_id" UUID NOT NULL,
    "action_type" VARCHAR(32) NOT NULL,
    "payload" JSONB NOT NULL,
    "rationale" VARCHAR(1000) NOT NULL,
    "status" VARCHAR(32) NOT NULL,
    "validation" JSONB NOT NULL,
    "proposed_by" JSONB NOT NULL,
    "dedupe_key" VARCHAR(200) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "decided_by_user_id" UUID,
    "decided_at" TIMESTAMPTZ(3),
    "decision_note" VARCHAR(500),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "action_proposals_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "action_proposals_id_organization_id_key" ON "action_proposals"("id", "organization_id");
CREATE INDEX "action_proposals_organization_id_status_created_at_idx" ON "action_proposals"("organization_id", "status", "created_at");
-- At most one live (not rejected, expired or cancelled) proposal per action type and insight.
CREATE UNIQUE INDEX "action_proposals_live_dedupe_key" ON "action_proposals"("organization_id", "dedupe_key") WHERE "status" NOT IN ('rejected_by_validator', 'rejected', 'expired', 'cancelled');
ALTER TABLE "action_proposals" ADD CONSTRAINT "action_proposals_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "action_proposals" ADD CONSTRAINT "action_proposals_insight_id_organization_id_fkey" FOREIGN KEY ("insight_id", "organization_id") REFERENCES "insights"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "action_proposals" ADD CONSTRAINT "action_proposals_decided_by_user_id_fkey" FOREIGN KEY ("decided_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "action_proposals" ADD CONSTRAINT "action_proposals_values_check" CHECK (
  "action_type" IN ('support_ticket', 'internal_task', 'sales_coaching')
  AND "status" IN ('proposed', 'validated', 'rejected_by_validator', 'pending_approval', 'approved', 'rejected', 'expired', 'cancelled', 'executing', 'executed', 'failed')
);

CREATE TABLE "action_executions" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "proposal_id" UUID NOT NULL,
    "status" VARCHAR(16) NOT NULL,
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "result" JSONB,
    "error_code" VARCHAR(64),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "action_executions_pkey" PRIMARY KEY ("id")
);
-- One execution record per proposal: retries update it, they never create a second one.
CREATE UNIQUE INDEX "action_executions_proposal_id_key" ON "action_executions"("proposal_id");
CREATE UNIQUE INDEX "action_executions_proposal_id_organization_id_key" ON "action_executions"("proposal_id", "organization_id");
ALTER TABLE "action_executions" ADD CONSTRAINT "action_executions_proposal_id_organization_id_fkey" FOREIGN KEY ("proposal_id", "organization_id") REFERENCES "action_proposals"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "action_executions" ADD CONSTRAINT "action_executions_values_check" CHECK ("status" IN ('running', 'succeeded', 'failed') AND "attempt" >= 0 AND "attempt" <= 10);

-- The mock external system: what an executed action "created".
CREATE TABLE "mock_tickets" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "proposal_id" UUID NOT NULL,
    "kind" VARCHAR(32) NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "body" VARCHAR(1000) NOT NULL,
    "team" VARCHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "mock_tickets_pkey" PRIMARY KEY ("id")
);
-- Idempotent execution: one ticket per proposal, whatever happens to retries and replays.
CREATE UNIQUE INDEX "mock_tickets_proposal_id_key" ON "mock_tickets"("proposal_id");
CREATE UNIQUE INDEX "mock_tickets_proposal_id_organization_id_key" ON "mock_tickets"("proposal_id", "organization_id");
ALTER TABLE "mock_tickets" ADD CONSTRAINT "mock_tickets_proposal_id_organization_id_fkey" FOREIGN KEY ("proposal_id", "organization_id") REFERENCES "action_proposals"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "audit_events" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "actor_type" VARCHAR(16) NOT NULL,
    "actor_id" VARCHAR(128),
    "action" VARCHAR(64) NOT NULL,
    "entity_type" VARCHAR(32) NOT NULL,
    "entity_id" UUID NOT NULL,
    "from_status" VARCHAR(32),
    "to_status" VARCHAR(32),
    "details" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "audit_events_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "audit_events_organization_id_entity_id_created_at_idx" ON "audit_events"("organization_id", "entity_id", "created_at");
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_actor_check" CHECK ("actor_type" IN ('user', 'agent', 'system'));
-- The audit trail is append-only: no row can be changed or removed (only an organization delete cascades).
CREATE FUNCTION audit_events_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM organizations WHERE id = OLD.organization_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'audit_events is append-only';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON "audit_events" FOR EACH ROW EXECUTE FUNCTION audit_events_append_only();
CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON "audit_events" FOR EACH ROW EXECUTE FUNCTION audit_events_append_only();

-- Milestone 3: feedback on extracted fields, topics, insights and chat answers.
CREATE TABLE "feedback" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "target_type" VARCHAR(32) NOT NULL,
    "target_id" UUID NOT NULL,
    "field" VARCHAR(32) NOT NULL DEFAULT '',
    "verdict" VARCHAR(16) NOT NULL,
    "corrected_value" VARCHAR(300),
    "note" VARCHAR(500),
    -- What produced the output the feedback is about (traceability across versions).
    "prompt_version" VARCHAR(64),
    "provider" VARCHAR(32),
    "model" VARCHAR(128),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "feedback_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "feedback_one_per_user_target_key" ON "feedback"("organization_id", "user_id", "target_type", "target_id", "field");
CREATE INDEX "feedback_organization_id_target_type_created_at_idx" ON "feedback"("organization_id", "target_type", "created_at");
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_values_check" CHECK (
  "target_type" IN ('extraction_field', 'topic_assignment', 'insight', 'chat_message')
  AND "verdict" IN ('correct', 'incorrect', 'unsupported', 'helpful')
);

-- Milestone 2 completion: large uploads are stored and ingested by the worker (bounded memory).
CREATE TABLE "ingestion_jobs" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "user_id" UUID,
    "status" VARCHAR(16) NOT NULL,
    "file_name" VARCHAR(255),
    "byte_size" BIGINT NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    -- Server-side path of the stored upload. Never returned by the API.
    "storage_path" VARCHAR(500) NOT NULL,
    "idempotency_key" VARCHAR(128),
    "batch_id" UUID,
    "error_code" VARCHAR(64),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "finished_at" TIMESTAMPTZ(3),
    CONSTRAINT "ingestion_jobs_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ingestion_jobs_id_organization_id_key" ON "ingestion_jobs"("id", "organization_id");
CREATE UNIQUE INDEX "ingestion_jobs_organization_id_idempotency_key_key" ON "ingestion_jobs"("organization_id", "idempotency_key");
CREATE INDEX "ingestion_jobs_organization_id_status_idx" ON "ingestion_jobs"("organization_id", "status");
ALTER TABLE "ingestion_jobs" ADD CONSTRAINT "ingestion_jobs_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ingestion_jobs" ADD CONSTRAINT "ingestion_jobs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ingestion_jobs" ADD CONSTRAINT "ingestion_jobs_batch_id_organization_id_fkey" FOREIGN KEY ("batch_id", "organization_id") REFERENCES "ingestion_batches"("id", "organization_id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ingestion_jobs" ADD CONSTRAINT "ingestion_jobs_values_check" CHECK ("status" IN ('queued', 'running', 'completed', 'failed') AND "byte_size" >= 0 AND "attempts" >= 0 AND "sha256" ~ '^[0-9a-f]{64}$');
