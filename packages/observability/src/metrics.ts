/**
 * In-process request metrics: counts by route and status class, and latency percentiles over a
 * bounded window of recent requests per route. Per process, reset on restart; for a fleet, export
 * spans or scrape each instance.
 */
export class RequestMetrics {
  private readonly routes = new Map<string, { count: number; errors: number; byStatus: Record<string, number>; window: number[] }>();
  constructor(private readonly windowSize = 2_048) {}

  record(method: string, route: string, status: number, ms: number): void {
    const key = `${method} ${route}`;
    const r = this.routes.get(key) ?? { count: 0, errors: 0, byStatus: {}, window: [] };
    r.count++;
    if (status >= 500) r.errors++;
    const cls = `${Math.floor(status / 100)}xx`;
    r.byStatus[cls] = (r.byStatus[cls] ?? 0) + 1;
    r.window.push(ms);
    if (r.window.length > this.windowSize) r.window.shift();
    this.routes.set(key, r);
  }

  snapshot(): Array<{ route: string; count: number; errors: number; byStatus: Record<string, number>; p50: number; p95: number; p99: number; sample: number }> {
    const q = (sorted: number[], p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]! : 0);
    return [...this.routes.entries()]
      .map(([route, r]) => {
        const sorted = [...r.window].sort((a, b) => a - b);
        return { route, count: r.count, errors: r.errors, byStatus: { ...r.byStatus }, p50: q(sorted, 0.5), p95: q(sorted, 0.95), p99: q(sorted, 0.99), sample: sorted.length };
      })
      .sort((a, b) => b.count - a.count || a.route.localeCompare(b.route));
  }
}
