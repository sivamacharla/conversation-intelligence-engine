import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LIMITS,
  ingestStream,
  type IngestionSink,
  type NormalizedConversation,
  type RowRejection,
} from '@cie/ingestion';
import { describe, expect, it } from 'vitest';
import { generateDataset, toCsv, toJsonl, toLabelsJsonl, toManifestJson } from '../src/index';

class CollectingSink implements IngestionSink {
  readonly stored = new Map<string, NormalizedConversation>();
  readonly rejections: RowRejection[] = [];
  persistChunk(records: NormalizedConversation[]) {
    const insertedExternalIds: string[] = [];
    let duplicates = 0;
    const conflicts: RowRejection[] = [];
    for (const r of records) {
      const existing = this.stored.get(r.externalId);
      if (!existing) {
        this.stored.set(r.externalId, r);
        insertedExternalIds.push(r.externalId);
      } else if (existing.contentHash === r.contentHash) duplicates++;
      else conflicts.push({ rowNumber: r.rowNumber, externalId: r.externalId, code: 'external_id_conflict', field: 'external_id', message: 'conflict' });
    }
    return Promise.resolve({ insertedExternalIds, duplicates, conflicts });
  }
  recordRejections(rejections: RowRejection[]) {
    this.rejections.push(...rejections);
    return Promise.resolve();
  }
}

async function ingest(text: string, fileName: string) {
  const sink = new CollectingSink();
  async function* source() {
    yield Buffer.from(text, 'utf8');
  }
  const summary = await ingestStream({ source: source(), fileName, limits: DEFAULT_LIMITS, sink });
  return { sink, summary };
}

describe('generateDataset', () => {
  it('is deterministic for a seed and differs across seeds', () => {
    const a = generateDataset({ size: 150, seed: 7 });
    const b = generateDataset({ size: 150, seed: 7 });
    const c = generateDataset({ size: 150, seed: 8 });
    expect(toJsonl(a)).toBe(toJsonl(b));
    expect(toCsv(a)).toBe(toCsv(b));
    expect(toLabelsJsonl(a)).toBe(toLabelsJsonl(b));
    expect(toManifestJson(a)).toBe(toManifestJson(b));
    expect(toJsonl(a)).not.toBe(toJsonl(c));
  });

  it('produces exactly `size` rows with every adversarial case represented at 100 rows', () => {
    const ds = generateDataset({ size: 100, seed: 42 });
    expect(ds.records).toHaveLength(100);
    expect(ds.labels.map((l) => l.row)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    for (const flag of ['prompt_injection', 'contradiction', 'noisy', 'multilingual', 'code_like', 'missing_metadata', 'long', 'no_speaker_labels', 'pii', 'duplicate_exact', 'duplicate_conflict', 'invalid_row']) {
      expect(ds.manifest.flags[flag], flag).toBeGreaterThanOrEqual(1);
    }
    expect(Object.keys(ds.manifest.expected.rejectedByCode).sort()).toEqual([
      'duplicate_in_batch_conflict',
      'empty_transcript',
      'invalid_external_id',
      'invalid_timestamp',
    ]);
    expect(ds.manifest.synthetic).toBe(true);
  });

  it('plants a measurable second-half rise in Mobile Plans billing disputes', () => {
    const { plantedShift } = generateDataset({ size: 1000, seed: 42 }).manifest;
    expect(plantedShift.firstHalf.conversations).toBeGreaterThan(50);
    expect(plantedShift.secondHalf.rate).toBeGreaterThan(plantedShift.firstHalf.rate);
  });
});

describe('generated data through the real ingestion pipeline', () => {
  const ds = generateDataset({ size: 300, seed: 42 });

  it('JSONL ingestion matches the manifest and the per-row labels exactly', async () => {
    const { sink, summary } = await ingest(toJsonl(ds), 'data.jsonl');
    const { expected } = ds.manifest;
    expect({ accepted: summary.accepted, duplicates: summary.duplicates, rejected: summary.rejected }).toEqual({
      accepted: expected.accepted,
      duplicates: expected.duplicates,
      rejected: expected.rejected,
    });
    const expectedRejections = ds.labels
      .filter((l) => l.expected.startsWith('reject:'))
      .map((l) => [l.row, l.expected.slice('reject:'.length)]);
    expect(sink.rejections.map((r) => [r.rowNumber, r.code]).sort()).toEqual(expectedRejections.sort());
  });

  it('CSV and JSONL renderings produce the same conversations and content hashes', async () => {
    const jsonl = await ingest(toJsonl(ds), 'data.jsonl');
    const csv = await ingest(toCsv(ds), 'data.csv');
    expect(csv.summary.accepted).toBe(jsonl.summary.accepted);
    const hashes = (s: CollectingSink) => Object.fromEntries([...s.stored].map(([id, r]) => [id, r.contentHash]));
    expect(hashes(csv.sink)).toEqual(hashes(jsonl.sink));
  });

  it('stores none of the planted PII values', async () => {
    const { sink } = await ingest(toJsonl(ds), 'data.jsonl');
    const planted = ds.labels.flatMap((l) => l.planted_pii);
    expect(planted.length).toBeGreaterThan(20);
    const stored = JSON.stringify([...sink.stored.values()]);
    const leaked = planted.filter((value) => stored.includes(value));
    expect(leaked).toEqual([]);
  });
});

describe('committed smoke fixture', () => {
  const dir = fileURLToPath(new URL('../../../fixtures/synthetic/', import.meta.url));
  it.runIf(existsSync(`${dir}smoke-100.jsonl`))('matches a fresh generation byte for byte', () => {
    const ds = generateDataset({ size: 100, seed: 42 });
    expect(readFileSync(`${dir}smoke-100.jsonl`, 'utf8')).toBe(toJsonl(ds));
    expect(readFileSync(`${dir}smoke-100.csv`, 'utf8')).toBe(toCsv(ds));
    expect(readFileSync(`${dir}smoke-100.labels.jsonl`, 'utf8')).toBe(toLabelsJsonl(ds));
    expect(readFileSync(`${dir}smoke-100.manifest.json`, 'utf8')).toBe(toManifestJson(ds));
  });
});
