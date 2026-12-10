import * as Sentry from '@sentry/node';
import { createTransport } from '@sentry/core';

// A placeholder DSN. Sentry needs a DSN to enable the client, but the transport below keeps every envelope in
// memory and never opens a network connection. `.invalid` is a reserved TLD that never resolves.
const PLACEHOLDER_DSN = 'https://public@sentry.invalid/1';

type EnvelopeItem = [{ type: string }, unknown];
const envelopeItems: EnvelopeItem[] = [];

export function initSentry(): void {
  Sentry.init({
    dsn: PLACEHOLDER_DSN,
    tracesSampleRate: 1,
    transport: transportOptions =>
      createTransport(transportOptions, async request => {
        envelopeItems.push(...parseEnvelopeItems(request.body));
        return { statusCode: 200 };
      }),
  });
}

export function resetEnvelopes(): void {
  envelopeItems.length = 0;
}

/** A span as the transport received it, with attribute values unwrapped. */
export interface ReceivedSpan {
  name: string;
  spanId: string;
  traceId: string;
  parentSpanId?: string;
  start: number;
  end: number;
  status: string;
  op?: string;
  attributes: Record<string, unknown>;
}

/** Flushes the client and returns every span the transport received (span streaming, the v11 default). */
export async function receivedSpans(): Promise<ReceivedSpan[]> {
  await Sentry.flush(2000);
  const spans: ReceivedSpan[] = [];
  for (const [header, payload] of envelopeItems) {
    if (header.type !== 'span') continue;
    for (const item of (payload as { items: RawSpan[] }).items) {
      const attributes: Record<string, unknown> = {};
      for (const [key, attribute] of Object.entries(item.attributes ?? {})) attributes[key] = attribute.value;
      spans.push({
        name: item.name,
        spanId: item.span_id,
        traceId: item.trace_id,
        parentSpanId: item.parent_span_id,
        start: item.start_timestamp,
        end: item.end_timestamp,
        status: item.status,
        op: attributes['sentry.op'] as string | undefined,
        attributes,
      });
    }
  }
  return spans;
}

interface RawSpan {
  name: string;
  span_id: string;
  trace_id: string;
  parent_span_id?: string;
  start_timestamp: number;
  end_timestamp: number;
  status: string;
  attributes?: Record<string, { value: unknown }>;
}

function parseEnvelopeItems(body: string | Uint8Array): EnvelopeItem[] {
  const text = typeof body === 'string' ? body : new TextDecoder().decode(body);
  const lines = text.split('\n').filter(line => line.length > 0);
  const items: EnvelopeItem[] = [];
  for (let i = 1; i + 1 < lines.length; i += 2) {
    items.push([JSON.parse(lines[i]!), JSON.parse(lines[i + 1]!)]);
  }
  return items;
}
