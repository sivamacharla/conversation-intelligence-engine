-- Work that started before a conversation was deleted (an upload that is resumed, a recording that is
-- retried) must not store it again. The marker holds a hash of the external id, not the id, and is
-- removed after 30 days, long after any such work has ended.
CREATE TABLE "deletion_markers" (
  "organization_id" UUID NOT NULL,
  "external_id_hash" CHAR(64) NOT NULL,
  "deleted_at" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "deletion_markers_pkey" PRIMARY KEY ("organization_id", "external_id_hash"),
  CONSTRAINT "deletion_markers_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "deletion_markers_deleted_at_idx" ON "deletion_markers"("deleted_at");
