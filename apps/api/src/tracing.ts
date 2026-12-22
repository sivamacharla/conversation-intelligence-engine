import { contextFromTraceparent, traceparentOf, type RequestMetrics } from '@cie/observability';
import { SpanKind, SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import type { FastifyInstance, FastifyRequest } from 'fastify';

const spans = new WeakMap<FastifyRequest, Span>();

/** The traceparent of the request's span, to store with work the request hands to the worker. */
export function traceparentFor(request: FastifyRequest): string | null {
  return traceparentOf(spans.get(request));
}

/**
 * One SERVER span per request (route template, method and status only; never the URL with its
 * query string), continuing an incoming W3C traceparent, and in-process latency metrics.
 */
export function registerTracing(app: FastifyInstance, metrics: RequestMetrics): void {
  const tracer = trace.getTracer('cie-api');
  app.addHook('onRequest', (request, _reply, done) => {
    const route = request.routeOptions.url ?? 'unmatched';
    spans.set(request, tracer.startSpan(`${request.method} ${route}`, { kind: SpanKind.SERVER, attributes: { 'http.request.method': request.method, 'http.route': route } }, contextFromTraceparent(request.headers.traceparent)));
    done();
  });
  app.addHook('onResponse', (request, reply, done) => {
    const route = request.routeOptions.url ?? 'unmatched';
    metrics.record(request.method, route, reply.statusCode, reply.elapsedTime);
    const span = spans.get(request);
    if (!span) return done();
    span.setAttribute('http.response.status_code', reply.statusCode);
    if (request.auth) span.setAttribute('cie.organization', request.auth.organizationSlug);
    if (reply.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
    span.end();
    done();
  });
}
