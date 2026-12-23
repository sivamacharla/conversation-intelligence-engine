import { describe, expect, it } from 'vitest';
import { createEmfMetrics, noMetrics } from '../src';

const setup = (over: Partial<Parameters<typeof createEmfMetrics>[0]> = {}) => {
  const lines: string[] = [];
  const m = createEmfMetrics({ service: 'worker', environment: 'test', write: (l) => void lines.push(l), now: () => 1_700_000_000_000, ...over });
  const read = () => lines.map((l) => JSON.parse(l) as Record<string, unknown> & { _aws: { Timestamp: number; CloudWatchMetrics: Array<{ Namespace: string; Dimensions: string[][]; Metrics: Array<{ Name: string; Unit: string }> }> } });
  return { m, lines, read };
};

describe('metrics in the log', () => {
  it('are one JSON line in the format CloudWatch reads: totals added up, levels replaced', () => {
    const { m, lines, read } = setup();
    m.count('ModelCalls');
    m.count('ModelCalls', 4);
    m.gauge('OldestWaitingSeconds', 30, 'Seconds');
    m.gauge('OldestWaitingSeconds', 12, 'Seconds');
    m.stop();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.endsWith('\n') && !lines[0]!.slice(0, -1).includes('\n')).toBe(true);
    expect(read()[0]).toEqual({
      _aws: { Timestamp: 1_700_000_000_000, CloudWatchMetrics: [{ Namespace: 'CIE', Dimensions: [['Environment', 'Service']], Metrics: [{ Name: 'ModelCalls', Unit: 'Count' }, { Name: 'OldestWaitingSeconds', Unit: 'Seconds' }] }] },
      Environment: 'test',
      Service: 'worker',
      ModelCalls: 5,
      OldestWaitingSeconds: 12,
    });
  });
  it('start again from nothing after each interval, and say 0 for what an alarm waits for', () => {
    const { m, read } = setup({ always: ['TasksFailed'] });
    m.count('TasksFailed', 2);
    m.flush();
    m.flush();
    m.stop();
    expect(read().map((l) => l.TasksFailed)).toEqual([2, 0, 0]);
    const quiet = setup();
    quiet.m.stop();
    expect(quiet.lines).toEqual([]);
  });
  it('never hold more than one line may, a number that is none, or a name that could carry data', () => {
    const { m, read } = setup();
    for (let i = 0; i < 130; i++) m.count(`M${i}`);
    m.count('Bad', Number.NaN);
    m.gauge('Bad', Number.POSITIVE_INFINITY);
    m.stop();
    const lines = read();
    expect(lines.map((l) => l._aws.CloudWatchMetrics[0]!.Metrics.length)).toEqual([100, 30]);
    for (const l of lines) for (const { Name } of l._aws.CloudWatchMetrics[0]!.Metrics) expect(typeof l[Name]).toBe('number');
    for (const name of ['user@example.com', 'org 1', '', '_aws', 'x'.repeat(65)]) expect(() => m.count(name), name).toThrow(RangeError);
    expect(() => noMetrics.count('anything goes')).not.toThrow();
  });
});
