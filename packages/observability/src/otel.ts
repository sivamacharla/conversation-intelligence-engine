import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, SimpleSpanProcessor, TracerProvider, type SpanExporter } from '@opentelemetry/sdk-trace';

export interface TracingHandle {
  enabled: boolean;
  shutdown(): Promise<void>;
}

/**
 * Registers an OpenTelemetry tracer provider when an OTLP endpoint (or a test exporter) is given;
 * otherwise does nothing and the API's no-op tracer stays in place, so spans cost almost nothing.
 * Span attributes are route templates, statuses, ids and counts only: never transcript text,
 * prompts, model output, credentials or query strings.
 */
export function initTracing(options: { serviceName: string; endpoint?: string; exporter?: SpanExporter; simple?: boolean }): TracingHandle {
  const exporter = options.exporter ?? (options.endpoint ? new OTLPTraceExporter({ url: options.endpoint }) : null);
  if (!exporter) return { enabled: false, shutdown: () => Promise.resolve() };
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': options.serviceName }),
    spanProcessors: [options.simple ? new SimpleSpanProcessor({ exporter }) : new BatchSpanProcessor({ exporter })],
  });
  const contextManager = new AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(contextManager);
  trace.setGlobalTracerProvider(provider);
  return {
    enabled: true,
    shutdown: async () => {
      await provider.shutdown();
      trace.disable();
      context.disable();
    },
  };
}

/** For tests: collects finished spans in memory. */
export { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
