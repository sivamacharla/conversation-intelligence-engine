# ADR 0003: Ingestion: redact before storage, dedupe by tenant external ID and content hash

- Status: accepted
- Date: 2026-12-20

## Context

Uploads may contain personal data, malformed rows, duplicates and replays of earlier files. The
specification requires that:

- replays do not duplicate conversations;
- one bad row cannot corrupt valid ones;
- unredacted PII never reaches provider requests, UI exports or logs.

## Decision

1. **Redact at ingest, before persistence.** The database stores only redacted text. Original text is
   not kept, so no secure-original store is needed in the demo. Each conversation records its
   `redaction_version` and per-type redaction counts. Masking limits are listed in `docs/SECURITY.md`.
2. **Identity:** `(organization_id, external_id)` is unique. `content_hash` is the SHA-256 of the
   canonical *pre-redaction* record: external ID, UTC time, metadata and speaker-tagged segments.
   - Same external ID, same hash: counted as a duplicate and skipped.
   - Same external ID, different hash: rejected with `external_id_conflict`. Versioning re-submitted
     conversations is future work.
3. **Row isolation:** each row is validated on its own; invalid rows become `IngestionRejection`
   rows with a code, the field name and a message that never echoes the value. Valid rows are
   inserted in chunks (default 250) with `INSERT ... ON CONFLICT DO NOTHING RETURNING`, so concurrent
   uploads of the same data cannot create duplicates.
4. **Batch idempotency:** an optional `Idempotency-Key` header is unique per tenant. Repeating it
   returns the original batch without reprocessing.
5. **Streaming:** the upload is streamed through a hashing and size-counting transform into a
   streaming CSV or JSONL parser. Memory is bounded by the chunk size, not by the file size.
6. **Synchronous in milestone 1:** ingestion runs inside the HTTP request with a hard size limit.
   Milestone 2 moves processing to the worker through the outbox. The batch's persisted state
   machine is already in place for that.

## Consequences

- Without original text, a redaction false positive cannot be undone for a stored conversation. The
  file has to be re-ingested after a redactor change.
- A batch that hits the size limit mid-stream (no `Content-Length`) is marked `failed`. Chunks that
  were already committed contain only valid rows and remain. A request whose `Content-Length` is
  already over the limit is refused before anything is written.
- Offsets are UTF-16 code-unit offsets (JavaScript string indices) into the conversation's redacted
  `transcript_text`.
