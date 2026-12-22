-- Password accounts. Demo users never have a password; accounts with one never sign in through demo login.
ALTER TABLE "users"
  ADD COLUMN "password_hash" VARCHAR(255),
  ADD COLUMN "password_changed_at" TIMESTAMPTZ(3),
  ADD COLUMN "failed_logins" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "locked_until" TIMESTAMPTZ(3);
ALTER TABLE "users" ADD CONSTRAINT "users_password_check" CHECK (NOT ("is_demo" AND "password_hash" IS NOT NULL) AND "failed_logins" >= 0);

-- Idle sessions end before their absolute expiry.
ALTER TABLE "sessions" ADD COLUMN "last_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
CREATE INDEX "sessions_expires_at_idx" ON "sessions"("expires_at");

CREATE TABLE "invitations" (
  "id" UUID NOT NULL,
  "organization_id" UUID NOT NULL,
  "email" VARCHAR(254) NOT NULL,
  "display_name" VARCHAR(200) NOT NULL,
  "role" "Role" NOT NULL,
  "token_hash" CHAR(64) NOT NULL,
  "invited_by_user_id" UUID,
  "expires_at" TIMESTAMPTZ(3) NOT NULL,
  "accepted_at" TIMESTAMPTZ(3),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "invitations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "invitations_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "invitations_invited_by_user_id_fkey" FOREIGN KEY ("invited_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "invitations_token_hash_key" ON "invitations"("token_hash");
CREATE INDEX "invitations_organization_id_idx" ON "invitations"("organization_id");

-- Conversations older than this many days are deleted by the worker. NULL keeps them.
ALTER TABLE "organizations" ADD COLUMN "retention_days" INTEGER;
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_retention_check" CHECK ("retention_days" IS NULL OR "retention_days" BETWEEN 1 AND 3650);
CREATE INDEX "audit_events_organization_id_created_at_idx" ON "audit_events"("organization_id", "created_at" DESC, "id" DESC);
