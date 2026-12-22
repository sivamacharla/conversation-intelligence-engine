-- Chat answers and action proposals also call the model; their calls go in the same ledger, with
-- no run. A call with a task always has a run.
ALTER TABLE "llm_calls" ALTER COLUMN "run_id" DROP NOT NULL;
ALTER TABLE "llm_calls" ADD CONSTRAINT "llm_calls_task_needs_run_check" CHECK ("task_id" IS NULL OR "run_id" IS NOT NULL);
