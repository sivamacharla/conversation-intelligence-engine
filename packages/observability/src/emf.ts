/**
 * Service metrics written to the log as CloudWatch's embedded metric format: CloudWatch reads them out
 * of the container's log, so there is no agent, no extra network call and nothing to lose when the
 * metric service is away. Any other log reader sees ordinary JSON lines.
 *
 * Only names chosen in code and numbers go in: no tenant, no user, no text. Two dimensions
 * (Environment, Service) keep the number of metrics, and their price, fixed.
 */
export type MetricUnit = 'Count' | 'Seconds' | 'None';

export interface MetricEmitter {
  /** Adds to a total for the current interval. */
  count(name: string, value?: number): void;
  /** Sets a level; the last value of an interval counts. */
  gauge(name: string, value: number, unit?: MetricUnit): void;
  flush(): void;
  /** Writes what is left and stops the timer. */
  stop(): void;
}

const NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
/** What one log line may hold, by CloudWatch's rules. */
const MAX_METRICS = 100;

export const noMetrics: MetricEmitter = { count: () => undefined, gauge: () => undefined, flush: () => undefined, stop: () => undefined };

export function createEmfMetrics(options: {
  service: string;
  environment: string;
  namespace?: string;
  intervalMs?: number;
  write?: (line: string) => void;
  now?: () => number;
  /** Totals that are written as 0 when nothing happened, so that an alarm sees "none" and not "no data". */
  always?: readonly string[];
}): MetricEmitter {
  const write = options.write ?? ((line: string) => void process.stdout.write(line));
  const now = options.now ?? Date.now;
  const totals = new Map<string, number>();
  const levels = new Map<string, { value: number; unit: MetricUnit }>();
  const check = (name: string, value: number) => {
    if (!NAME.test(name)) throw new RangeError('a metric name is letters and digits');
    return Number.isFinite(value);
  };
  const flush = () => {
    for (const name of options.always ?? []) if (!totals.has(name)) totals.set(name, 0);
    const all: Array<[name: string, value: number, unit: MetricUnit]> = [...[...totals].map(([n, v]) => [n, v, 'Count'] as [string, number, MetricUnit]), ...[...levels].map(([n, l]) => [n, l.value, l.unit] as [string, number, MetricUnit])];
    totals.clear();
    levels.clear();
    for (let i = 0; i < all.length; i += MAX_METRICS) {
      const part = all.slice(i, i + MAX_METRICS);
      write(
        `${JSON.stringify({
          _aws: { Timestamp: now(), CloudWatchMetrics: [{ Namespace: options.namespace ?? 'CIE', Dimensions: [['Environment', 'Service']], Metrics: part.map(([Name, , Unit]) => ({ Name, Unit })) }] },
          Environment: options.environment,
          Service: options.service,
          ...Object.fromEntries(part.map(([name, value]) => [name, value])),
        })}\n`,
      );
    }
  };
  const timer = setInterval(flush, options.intervalMs ?? 60_000);
  timer.unref();
  return {
    count: (name, value = 1) => void (check(name, value) && totals.set(name, (totals.get(name) ?? 0) + value)),
    gauge: (name, value, unit = 'None') => void (check(name, value) && levels.set(name, { value, unit })),
    flush,
    stop() {
      clearInterval(timer);
      flush();
    },
  };
}
