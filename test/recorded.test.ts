// Replays RECORDED live runs (test/fixtures/recorded/*.json): the messages that query() yielded and the hook inputs
// the CLI sent, in their recorded order and at their recorded times. The runs used claude-haiku-5-5 and Agent SDK
// 0.3.341. Replaying them here calls no model and sends nothing: Sentry runs with a placeholder DSN and an
// in-memory transport. The expected numbers below come from the recordings.
import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type { HookInput, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { instrumentQuery } from '../src/index.js';
import { fakeQuery } from './helpers/fake-query.js';
import type { Step } from './helpers/fake-query.js';
import { initSentry, receivedSpans, resetEnvelopes } from './helpers/sentry.js';
import type { ReceivedSpan } from './helpers/sentry.js';

interface Entry {
  t: number;
  kind: string;
  data: unknown;
}

const load = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/recorded/${name}.json`, import.meta.url), 'utf8')) as { record: Entry[] };
// A toy run: two Reads (one fails) and a background subagent.
const fixture = load('2026-12-11-background-subagent');
// The claims-check agent, version 1: its compound Bash command was denied by the permission rules.
const deniedBash = load('2026-12-12-denied-bash');

const T0 = Date.UTC(2026, 11, 11, 0, 0, 0);
const at = (ms: number) => (T0 + ms) / 1000;

function steps(record: Entry[]): Step[] {
  const script: Step[] = [];
  let clock = 0;
  for (const entry of record) {
    if (entry.t > clock) script.push({ advance: entry.t - clock });
    clock = Math.max(clock, entry.t);
    script.push(entry.kind === 'message' ? { message: entry.data as SDKMessage } : { hook: entry.data as HookInput });
  }
  return script;
}

beforeAll(() => initSentry());
beforeEach(() => {
  resetEnvelopes();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());

async function replay(run = fixture, agentName = 'live-check'): Promise<ReceivedSpan[]> {
  const { queryFn } = fakeQuery(steps(run.record), ms => vi.setSystemTime(Date.now() + ms));
  const traced = instrumentQuery(queryFn, { parentSpan: null, agentName });
  for await (const _ of traced({ prompt: 'recorded', options: {} })) {
    // consume
  }
  return receivedSpans();
}

const named = (spans: ReceivedSpan[], name: string) => spans.filter(span => span.name === name);

test('recorded run: one chat span per response, even when tools run while the response is still streaming', async () => {
  const spans = await replay();
  const chats = spans.filter(span => span.op === 'gen_ai.chat');
  const ids = chats.map(chat => chat.attributes['gen_ai.response.id']);
  expect(new Set(ids).size).toBe(ids.length);
  expect(chats).toHaveLength(6);

  // This response asked for two Reads; the first Read ran and returned before the second tool_use block arrived.
  const first = chats.find(chat => chat.attributes['gen_ai.response.id'] === 'msg_011ChvCPdZazpiuUmJwK2vES')!;
  expect(first.attributes['gen_ai.usage.input_tokens']).toBe(5012);
  expect(first.attributes['gen_ai.usage.output_tokens']).toBe(344);
  expect(first.attributes['gen_ai.response.finish_reasons']).toBe('["tool_use"]');
  // It starts at the `requesting` status (3.735 s), not at the start of the run: the CLI was starting up until then.
  expect(first.start).toBeCloseTo(at(3735), 3);
  expect(first.end).toBeCloseTo(at(5932), 3);
  expect(first.attributes['gen_ai.response.streaming']).toBe(true);
  expect(first.attributes['gen_ai.response.time_to_first_chunk']).toBeCloseTo(0.983, 3);

  const inputSum = chats.reduce((sum, chat) => sum + (chat.attributes['gen_ai.usage.input_tokens'] as number), 0);
  expect(inputSum).toBe(27070);
});

test('recorded run: tool spans, including the failed Read', async () => {
  const spans = await replay();
  const reads = named(spans, 'execute_tool Read');
  expect(reads.map(read => read.status).sort()).toEqual(['error', 'ok']);
  expect(reads.find(read => read.status === 'error')!.attributes['error.type']).toBe('tool_error');
  expect(spans).toHaveLength(12);
});

test('recorded run: a background subagent nests under its Agent call and outlives it', async () => {
  const spans = await replay();
  const root = named(spans, 'invoke_agent live-check')[0]!;
  const agentTool = named(spans, 'execute_tool Agent')[0]!;
  const subagent = named(spans, 'invoke_agent file-counter')[0]!;

  expect(agentTool.parentSpanId).toBe(root.spanId);
  expect(subagent.parentSpanId).toBe(agentTool.spanId);
  // The Agent call returned `async_launched` after ~10 ms; the subagent ran for ~2.3 s after that.
  expect(agentTool.end - agentTool.start).toBeLessThan(0.05);
  expect(subagent.end).toBeCloseTo(at(9978), 3);
  expect(subagent.end).toBeGreaterThan(agentTool.end + 2);

  const subagentChats = spans.filter(span => span.op === 'gen_ai.chat' && span.parentSpanId === subagent.spanId);
  expect(subagentChats).toHaveLength(2);
  // Subagent responses had no stream events, so their chat spans have input tokens but no output tokens.
  for (const chat of subagentChats) expect(chat.attributes).not.toHaveProperty('gen_ai.usage.output_tokens');
  expect(named(spans, 'execute_tool Glob')[0]!.parentSpanId).toBe(subagent.spanId);
});

test('recorded run: the root span takes the totals of the last of the two results', async () => {
  const spans = await replay();
  const root = named(spans, 'invoke_agent live-check')[0]!;
  expect(root.status).toBe('ok');
  expect(root.attributes['gen_ai.usage.input_tokens']).toBe(28438);
  expect(root.attributes['gen_ai.usage.cache_read.input_tokens']).toBe(18375);
  expect(root.attributes['gen_ai.usage.output_tokens']).toBe(806);
  expect(root.attributes['gen_ai.cost.total_tokens']).toBeCloseTo(0.0023575749999999998, 12);
  expect(root.end).toBeCloseTo(at(11129), 0);
});

test('recorded claims-check run: a denied tool call gets error.type permission_denied', async () => {
  const spans = await replay(deniedBash, 'claims-check');
  expect(spans).toHaveLength(14);

  const bash = named(spans, 'execute_tool Bash')[0]!;
  expect(bash.status).toBe('error');
  expect(bash.attributes['error.type']).toBe('permission_denied');
  // The call never ran: 5 ms from the PreToolUse hook to the refusal.
  expect(bash.end - bash.start).toBeLessThan(0.05);
  // Every other tool call ran and succeeded.
  const otherTools = spans.filter(span => span.op === 'gen_ai.execute_tool' && span !== bash);
  expect(otherTools).toHaveLength(7);
  for (const tool of otherTools) expect(tool.status).toBe('ok');
});

test('recorded claims-check run: every chat span has real output tokens, and they add up to the run total', async () => {
  const spans = await replay(deniedBash, 'claims-check');
  const chats = spans.filter(span => span.op === 'gen_ai.chat');
  expect(chats.map(chat => chat.attributes['gen_ai.usage.output_tokens'])).toEqual([211, 2788, 521, 276, 4381]);

  const root = named(spans, 'invoke_agent claims-check')[0]!;
  expect(root.attributes['gen_ai.usage.output_tokens']).toBe(8194);
  // 17 output tokens and 1446 input tokens are not on any chat span: the CLI's hidden session-title request.
  expect(8194 - (211 + 2788 + 521 + 276 + 4381)).toBe(17);
  const chatInput = chats.reduce((sum, chat) => sum + (chat.attributes['gen_ai.usage.input_tokens'] as number), 0);
  expect((root.attributes['gen_ai.usage.input_tokens'] as number) - chatInput).toBe(1446);
  // The two long chat spans: planning after the first reads, and writing the report.
  expect(chats.map(chat => Math.round(chat.end - chat.start))).toEqual([2, 14, 4, 2, 19]);
});
