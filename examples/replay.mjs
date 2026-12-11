// Offline demo: replays a recorded live run through the tracer and prints the spans Sentry would receive.
// No model is called and nothing is sent: Sentry runs with a placeholder DSN and an in-memory transport.
// Usage: npm run demo
import * as Sentry from '@sentry/node';
import { createTransport } from '@sentry/core';
import { readFileSync } from 'node:fs';
import { ClaudeAgentTracer } from '../dist/index.js';

const fixturePath = process.argv[2] ?? new URL('../test/fixtures/recorded/2026-12-11-background-subagent.json', import.meta.url);
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));

const spans = [];
Sentry.init({
  dsn: 'https://public@sentry.invalid/1',
  tracesSampleRate: 1,
  transport: options =>
    createTransport(options, async request => {
      const text = typeof request.body === 'string' ? request.body : new TextDecoder().decode(request.body);
      const lines = text.split('\n').filter(Boolean);
      for (let i = 1; i + 1 < lines.length; i += 2) {
        if (JSON.parse(lines[i]).type === 'span') spans.push(...JSON.parse(lines[i + 1]).items);
      }
      return { statusCode: 200 };
    }),
});

// Replay with the recorded clock: entry.t is milliseconds since the run started. The start is a fixed instant, so
// the printed numbers are the same on every run (with Date.now() the rounding of x.xx5 values flipped between runs).
const t0 = Date.UTC(2026, 11, 11);
let clock = t0;
const tracer = new ClaudeAgentTracer({ agentName: fixture.agentName ?? 'live-check', parentSpan: null, now: () => clock });
for (const entry of fixture.record) {
  clock = t0 + entry.t;
  if (entry.kind === 'message') tracer.handleMessage(entry.data);
  else tracer.handleHook(entry.data);
}
tracer.finish();
await Sentry.flush(2000);

const byId = new Map(spans.map(span => [span.span_id, span]));
const children = new Map();
for (const span of spans) {
  const parent = byId.has(span.parent_span_id) ? span.parent_span_id : 'root';
  children.set(parent, [...(children.get(parent) ?? []), span]);
}
const attr = (span, key) => span.attributes?.[key]?.value;
const start = Math.min(...spans.map(span => span.start_timestamp));
const k = n => (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n));

function print(span, depth) {
  // Whole milliseconds first: the timestamps are floats in seconds and carry rounding noise.
  const ms = seconds => Math.round(seconds * 1000);
  const from = ((ms(span.start_timestamp) - ms(start)) / 1000).toFixed(2).padStart(5);
  const duration = `${((ms(span.end_timestamp) - ms(span.start_timestamp)) / 1000).toFixed(2)}s`.padStart(6);
  const input = attr(span, 'gen_ai.usage.input_tokens');
  const output = attr(span, 'gen_ai.usage.output_tokens');
  const tokens = input === undefined ? '' : `${k(input)} in${output === undefined ? '' : ` + ${output} out`}`;
  const error = span.status === 'ok' ? '' : `  ${span.status}: ${attr(span, 'error.type') ?? ''}`;
  console.log(`${from}s ${duration}  ${'  '.repeat(depth)}${span.name.padEnd(34 - depth * 2)} ${tokens}${error}`);
  for (const child of (children.get(span.span_id) ?? []).sort((a, b) => a.start_timestamp - b.start_timestamp)) print(child, depth + 1);
}

console.log(`Recorded run: ${fixture.model}, Claude Agent SDK ${fixture.sdkVersion}, ${fixture.record.length} messages and hook calls`);
console.log(`${spans.length} spans, as Sentry would receive them:\n`);
console.log(' start  length  span                               tokens');
for (const span of children.get('root') ?? []) print(span, 0);
const root = (children.get('root') ?? [])[0];
console.log(
  `\nRun total: ${k(attr(root, 'gen_ai.usage.input_tokens'))} in + ${attr(root, 'gen_ai.usage.output_tokens')} out, $${attr(root, 'gen_ai.cost.total_tokens').toFixed(4)} (SDK estimate)`,
);
