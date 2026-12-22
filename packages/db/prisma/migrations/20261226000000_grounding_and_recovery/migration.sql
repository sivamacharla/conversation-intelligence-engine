-- Verified statements behind each chat answer (every number with its metric, subject, period and counts).
ALTER TABLE "chat_messages" ADD COLUMN "statements" JSONB;
CREATE INDEX "chat_messages_thread_id_created_at_id_idx" ON "chat_messages"("thread_id", "created_at" DESC, "id" DESC);

-- One question at a time per thread. The claim expires, so a crashed request cannot lock a thread.
ALTER TABLE "chat_threads" ADD COLUMN "answering_token" UUID, ADD COLUMN "answering_until" TIMESTAMPTZ(3);
ALTER TABLE "chat_threads" ADD CONSTRAINT "chat_threads_answering_check" CHECK (("answering_token" IS NULL) = ("answering_until" IS NULL));

-- Action executions are leased like analysis tasks. (lease_owner, attempt) is the fencing token: a
-- worker that lost its lease cannot commit.
ALTER TABLE "action_executions" ADD COLUMN "lease_owner" VARCHAR(128), ADD COLUMN "lease_expires_at" TIMESTAMPTZ(3);
CREATE INDEX "action_proposals_status_updated_at_idx" ON "action_proposals"("status", "updated_at");

-- An event that can never be published (unknown topic, malformed payload) is set aside with its reason
-- instead of being retried forever ahead of good events.
ALTER TABLE "outbox_events" ADD COLUMN "dead_lettered_at" TIMESTAMPTZ(3);
CREATE INDEX "outbox_events_pending_idx" ON "outbox_events"("available_at", "id") WHERE "published_at" IS NULL AND "dead_lettered_at" IS NULL;
