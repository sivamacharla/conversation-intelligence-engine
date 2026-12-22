-- Spending limits an administrator sets. Without a row, paid model calls are refused for the organization.
CREATE TABLE "organization_limits" (
  "organization_id" UUID NOT NULL,
  "daily_cost_micros" BIGINT NOT NULL,
  "monthly_cost_micros" BIGINT NOT NULL,
  "updated_by_user_id" UUID,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "organization_limits_pkey" PRIMARY KEY ("organization_id"),
  CONSTRAINT "organization_limits_values_check" CHECK ("daily_cost_micros" >= 0 AND "monthly_cost_micros" >= "daily_cost_micros"),
  CONSTRAINT "organization_limits_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "organization_limits_updated_by_user_id_fkey" FOREIGN KEY ("updated_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- Spending per organization and period (UTC day "D" or month "M"), including what calls in flight hold.
CREATE TABLE "organization_usage" (
  "organization_id" UUID NOT NULL,
  "period" CHAR(1) NOT NULL,
  "period_start" DATE NOT NULL,
  "requests" INTEGER NOT NULL DEFAULT 0,
  "tokens" BIGINT NOT NULL DEFAULT 0,
  "cost_micros" BIGINT NOT NULL DEFAULT 0,
  CONSTRAINT "organization_usage_pkey" PRIMARY KEY ("organization_id", "period", "period_start"),
  CONSTRAINT "organization_usage_values_check" CHECK ("period" IN ('D', 'M') AND "requests" >= 0 AND "tokens" >= 0 AND "cost_micros" >= 0),
  CONSTRAINT "organization_usage_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- One row per paid call, written before it is sent. It is settled exactly once; one left "held" by a
-- process that died is settled at its worst case when it expires.
CREATE TABLE "llm_reservations" (
  "id" UUID NOT NULL,
  "organization_id" UUID NOT NULL,
  "provider" VARCHAR(32) NOT NULL,
  "model" VARCHAR(128) NOT NULL,
  "status" VARCHAR(16) NOT NULL,
  "held_tokens" BIGINT NOT NULL,
  "held_cost_micros" BIGINT NOT NULL,
  "charged_tokens" BIGINT,
  "charged_cost_micros" BIGINT,
  "day" DATE NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expires_at" TIMESTAMPTZ(3) NOT NULL,
  "settled_at" TIMESTAMPTZ(3),
  CONSTRAINT "llm_reservations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "llm_reservations_values_check" CHECK ("status" IN ('held', 'settled', 'released', 'expired') AND "held_tokens" >= 0 AND "held_cost_micros" >= 0 AND COALESCE("charged_tokens", 0) >= 0 AND COALESCE("charged_cost_micros", 0) >= 0 AND ("status" = 'held') = ("settled_at" IS NULL)),
  CONSTRAINT "llm_reservations_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "llm_reservations_organization_id_created_at_idx" ON "llm_reservations"("organization_id", "created_at");
CREATE INDEX "llm_reservations_held_idx" ON "llm_reservations"("expires_at") WHERE "status" = 'held';
