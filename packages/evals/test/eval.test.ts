import { describe, expect, it } from 'vitest';
import { checkReport, generateDataset, labelledViews, MOCK_DISCLAIMER, runMockEval } from '../src/index';

describe('mock evaluation harness', () => {
  it('builds inputs through the real ingestion path, aligned with labels', () => {
    const dataset = generateDataset({ size: 60, seed: 5 });
    const views = labelledViews(dataset);
    expect(views.length).toBe(dataset.labels.filter((l) => l.expected === 'accept').length);
    for (const v of views) expect(v.view.id).toBe(v.label.external_id);
  });

  it('runs end to end, labels itself as mock, and passes its invariant checks', async () => {
    const report = await runMockEval({ size: 150, seed: 3, sampleSize: 30 });
    expect(report.provider).toBe('mock');
    expect(report.disclaimer).toBe(MOCK_DISCLAIMER);
    expect(report.dataset.accepted).toBeGreaterThan(100);
    expect(report.metrics.extracted).toBe(report.dataset.accepted);
    expect(report.metrics.invalidEvidenceSpans).toBe(0);
    expect(report.metrics.plantedPiiLeaks).toBe(0);
    expect(report.faults.every((f) => f.withInjectedText > 0)).toBe(true);
    expect(checkReport(report)).toEqual([]);
  });

  it('the checks fail loudly when an invariant is broken or nothing was evaluated', async () => {
    const report = await runMockEval({ size: 40, seed: 9, sampleSize: 10 });
    expect(checkReport({ ...report, metrics: { ...report.metrics, invalidEvidenceSpans: 1 } })).toContainEqual(expect.stringContaining('evidence spans'));
    expect(checkReport({ ...report, metrics: { ...report.metrics, plantedPiiLeaks: 2 } })).toContainEqual(expect.stringContaining('personal values'));
    expect(checkReport({ ...report, dataset: { ...report.dataset, accepted: 0 } })).toContainEqual(expect.stringContaining('extracted'));
    const broken = report.faults.map((f, i) => (i === 0 ? { ...f, acceptedFieldsFromInjectedTextOnly: 1 } : f));
    expect(checkReport({ ...report, faults: broken })).toContainEqual(expect.stringContaining('broke an invariant'));
  });
});
