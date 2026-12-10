// HAND-WRITTEN fixture (see test/fixtures/hand-written.ts). Checks the mapping with Sentry's older
// `traceLifecycle: 'static'`. No model is called and nothing leaves the process.
//
// In static mode, @sentry/core 11.26.0 sends the root span as a transaction event, but moves every child span whose
// op starts with `gen_ai.` out of the transaction into a v2 span item in the same envelope
// (extractGenAiSpansFromEvent in @sentry/core, called from Client.sendEvent). This test pins that behaviour.
import * as Sentry from '@sentry/node';
import { createTransport } from '@sentry/core';
import { expect, test } from 'vitest';
import { instrumentQuery } from '../src/index.js';
import * as f from './fixtures/hand-written.js';
import { fakeQuery } from './helpers/fake-query.js';

interface TransactionEvent {
  transaction: string;
  contexts: { trace: { op: string; span_id: string; data: Record<string, unknown> } };
  spans: unknown[];
}

interface V2Span {
  name: string;
  parent_span_id: string;
  status: string;
  attributes: Record<string, { value: unknown }>;
}

test('static trace lifecycle: root as a transaction, gen_ai child spans as v2 span items', async () => {
  const transactions: TransactionEvent[] = [];
  const spanItems: V2Span[] = [];
  Sentry.init({
    dsn: 'https://public@sentry.invalid/1',
    tracesSampleRate: 1,
    traceLifecycle: 'static',
    transport: options =>
      createTransport(options, async request => {
        const text = typeof request.body === 'string' ? request.body : new TextDecoder().decode(request.body);
        const lines = text.split('\n').filter(Boolean);
        for (let i = 1; i + 1 < lines.length; i += 2) {
          const type = JSON.parse(lines[i]!).type;
          const payload = JSON.parse(lines[i + 1]!);
          if (type === 'transaction') transactions.push(payload);
          if (type === 'span') spanItems.push(...payload.items);
        }
        return { statusCode: 200 };
      }),
  });

  const input = { file_path: '/tmp/a.txt' };
  const { queryFn } = fakeQuery(
    [
      { message: f.init() },
      { message: f.assistant('msg_1', [f.toolUse('tu_read', 'Read', input)], { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 5 }) },
      { hook: f.preToolUse('tu_read', 'Read', input) },
      { hook: f.postToolUseFailure('tu_read', 'Read', input, 'ENOENT') },
      { message: f.toolResult('tu_read', 'ENOENT', { isError: true }) },
      { message: f.assistant('msg_2', [f.text('Missing.')], { input_tokens: 12, output_tokens: 1 }) },
      { message: f.result({ [f.MODEL]: { inputTokens: 22, outputTokens: 9, cacheReadInputTokens: 5, cacheCreationInputTokens: 0 } }) },
    ],
    () => {},
  );
  for await (const _ of instrumentQuery(queryFn, { parentSpan: null })({ prompt: 'x' })) {
    // drain
  }
  await Sentry.flush(2000);

  expect(transactions).toHaveLength(1);
  const transaction = transactions[0]!;
  expect(transaction.transaction).toBe('invoke_agent claude-agent');
  expect(transaction.contexts.trace.op).toBe('gen_ai.invoke_agent');
  expect(transaction.contexts.trace.data).toMatchObject({ 'gen_ai.usage.input_tokens': 27, 'gen_ai.usage.output_tokens': 9 });
  expect(transaction.spans).toEqual([]);

  const rootId = transaction.contexts.trace.span_id;
  expect(spanItems.map(s => s.name).sort()).toEqual(['chat claude-sonnet-5-5', 'chat claude-sonnet-5-5', 'execute_tool Read']);
  for (const span of spanItems) expect(span.parent_span_id).toBe(rootId);

  const tool = spanItems.find(s => s.name === 'execute_tool Read')!;
  expect(tool.status).toBe('error');
  expect(tool.attributes['error.type']?.value).toBe('tool_error');
  const chat = spanItems.find(s => s.attributes['gen_ai.response.id']?.value === 'msg_1')!;
  expect(chat.attributes['gen_ai.usage.input_tokens']?.value).toBe(15);
});
