// These tests drive the wrapper with HAND-WRITTEN message sequences (test/fixtures/hand-written.ts) through a fake
// query() (test/helpers/fake-query.ts). No model is called and nothing leaves the process: Sentry runs with a
// placeholder DSN and an in-memory transport. Passing tests are not evidence that a live run works.
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { instrumentQuery, mergeHooks } from '../src/index.js';
import * as f from './fixtures/hand-written.js';
import { fakeQuery } from './helpers/fake-query.js';
import type { Step } from './helpers/fake-query.js';
import { initSentry, receivedSpans, resetEnvelopes } from './helpers/sentry.js';
import type { ReceivedSpan } from './helpers/sentry.js';

const T0 = Date.UTC(2026, 11, 11, 0, 0, 0);
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
const seconds = (msFromT0: number) => (T0 + msFromT0) / 1000;

beforeAll(() => initSentry());
beforeEach(() => {
  resetEnvelopes();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
});
afterEach(() => vi.useRealTimers());

async function run(script: Step[], options: Parameters<typeof instrumentQuery>[1] = {}, prompt = 'List the files') {
  const { queryFn, calls } = fakeQuery(script, advance);
  const traced = instrumentQuery(queryFn, { parentSpan: null, ...options });
  const messages = [];
  for await (const message of traced({ prompt, options: {} })) messages.push(message);
  return { spans: await receivedSpans(), messages, calls };
}

function byName(spans: ReceivedSpan[], name: string): ReceivedSpan[] {
  return spans.filter(span => span.name === name);
}

function one(spans: ReceivedSpan[], name: string): ReceivedSpan {
  const found = byName(spans, name);
  expect(found, `spans named ${name}: ${spans.map(s => s.name).join(', ')}`).toHaveLength(1);
  return found[0]!;
}

const readInput = { file_path: '/tmp/a.txt' };

/** One model turn that calls Read, a tool run timed by hooks, then a final text turn. */
function singleToolScript(): Step[] {
  return [
    { message: f.init() },
    { advance: 1000 },
    {
      message: f.assistant('msg_1', [f.toolUse('tu_read', 'Read', readInput)], {
        input_tokens: 10,
        output_tokens: 1,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 5,
      }),
    },
    { advance: 50 },
    { hook: f.preToolUse('tu_read', 'Read', readInput) },
    { advance: 200 },
    { hook: f.postToolUse('tu_read', 'Read', readInput, { content: 'hello' }) },
    { advance: 10 },
    { message: f.toolResult('tu_read', 'hello') },
    { advance: 700 },
    { message: f.assistant('msg_2', [f.text('The file says hello.')], { input_tokens: 20, output_tokens: 1, cache_read_input_tokens: 115 }) },
    { advance: 40 },
    {
      message: f.result(
        { [f.MODEL]: { inputTokens: 30, outputTokens: 42, cacheReadInputTokens: 215, cacheCreationInputTokens: 5 } },
        { cost: 0.0123, result: 'The file says hello.' },
      ),
    },
  ];
}

describe('single agent run', () => {
  test('emits invoke_agent, one chat span per response and an execute_tool span', async () => {
    const { spans, messages } = await run(singleToolScript(), { agentName: 'file-bot' });

    expect(messages).toHaveLength(5);
    expect(spans.map(s => s.name).sort()).toEqual(
      ['chat claude-sonnet-5-5', 'chat claude-sonnet-5-5', 'execute_tool Read', 'invoke_agent file-bot'].sort(),
    );

    const root = one(spans, 'invoke_agent file-bot');
    expect(root.parentSpanId).toBeUndefined();
    expect(root.op).toBe('gen_ai.invoke_agent');
    expect(root.status).toBe('ok');
    expect(root.attributes).toMatchObject({
      'sentry.origin': 'auto.ai.claude_agent_sdk',
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.agent.name': 'file-bot',
      'gen_ai.conversation.id': f.SESSION_ID,
      // From modelUsage: 30 uncached + 215 cache read + 5 cache creation.
      'gen_ai.usage.input_tokens': 250,
      'gen_ai.usage.cache_read.input_tokens': 215,
      'gen_ai.usage.cache_creation.input_tokens': 5,
      'gen_ai.usage.output_tokens': 42,
      'gen_ai.usage.total_tokens': 292,
      'gen_ai.cost.total_tokens': 0.0123,
    });
    expect(root.start).toBeCloseTo(seconds(0), 3);
    expect(root.end).toBeCloseTo(seconds(2000), 3);

    const [chat1, chat2] = byName(spans, 'chat claude-sonnet-5-5').sort((a, b) => a.start - b.start);
    for (const chat of [chat1!, chat2!]) {
      expect(chat.parentSpanId).toBe(root.spanId);
      expect(chat.op).toBe('gen_ai.chat');
      expect(chat.attributes).toMatchObject({
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': f.MODEL,
        'gen_ai.response.model': f.MODEL,
        'gen_ai.agent.name': 'file-bot',
        'gen_ai.conversation.id': f.SESSION_ID,
      });
      // Per-message output_tokens is a placeholder in the SDK, so chat spans carry no output count without stream events.
      expect(chat.attributes).not.toHaveProperty('gen_ai.usage.output_tokens');
    }
    expect(chat1!.attributes).toMatchObject({
      'gen_ai.response.id': 'msg_1',
      'gen_ai.usage.input_tokens': 115,
      'gen_ai.usage.cache_read.input_tokens': 100,
      'gen_ai.usage.cache_creation.input_tokens': 5,
    });
    expect(chat2!.attributes).toMatchObject({
      'gen_ai.response.id': 'msg_2',
      'gen_ai.usage.input_tokens': 135,
      'gen_ai.usage.cache_read.input_tokens': 115,
      'gen_ai.usage.cache_creation.input_tokens': 0,
    });
    // chat 1: run start to its message; chat 2: tool result to its message.
    expect(chat1!.start).toBeCloseTo(seconds(0), 3);
    expect(chat1!.end).toBeCloseTo(seconds(1000), 3);
    expect(chat2!.start).toBeCloseTo(seconds(1260), 3);
    expect(chat2!.end).toBeCloseTo(seconds(1960), 3);

    const tool = one(spans, 'execute_tool Read');
    expect(tool.parentSpanId).toBe(root.spanId);
    expect(tool.op).toBe('gen_ai.execute_tool');
    expect(tool.status).toBe('ok');
    expect(tool.attributes).toMatchObject({
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': 'Read',
      'gen_ai.tool.call.id': 'tu_read',
      'gen_ai.agent.name': 'file-bot',
    });
    // The tool_use block arrives before PreToolUse here, so the span starts at the block.
    expect(tool.start).toBeCloseTo(seconds(1000), 3);
    expect(tool.end).toBeCloseTo(seconds(1250), 3);
  });

  test('keeps prompt, tool and model content off by default', async () => {
    const { spans } = await run(singleToolScript());
    const contentKeys = [
      'gen_ai.input.messages',
      'gen_ai.output.messages',
      'gen_ai.tool.call.arguments',
      'gen_ai.tool.call.result',
    ];
    for (const span of spans) {
      for (const key of contentKeys) expect(span.attributes, `${span.name} ${key}`).not.toHaveProperty(key);
    }
  });

  test('records content when recordInputs and recordOutputs are on', async () => {
    const { spans } = await run(singleToolScript(), { recordInputs: true, recordOutputs: true }, 'Read /tmp/a.txt');
    const root = one(spans, 'invoke_agent claude-agent');
    expect(JSON.parse(root.attributes['gen_ai.input.messages'] as string)).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'Read /tmp/a.txt' }] },
    ]);
    expect(JSON.parse(root.attributes['gen_ai.output.messages'] as string)).toEqual([
      { role: 'assistant', parts: [{ type: 'text', content: 'The file says hello.' }] },
    ]);

    const tool = one(spans, 'execute_tool Read');
    expect(JSON.parse(tool.attributes['gen_ai.tool.call.arguments'] as string)).toEqual(readInput);
    // From the PostToolUse hook's tool_response, which ends the span before the tool_result message arrives.
    expect(JSON.parse(tool.attributes['gen_ai.tool.call.result'] as string)).toEqual({ content: 'hello' });

    const chats = byName(spans, 'chat claude-sonnet-5-5').sort((a, b) => a.start - b.start);
    expect(JSON.parse(chats[0]!.attributes['gen_ai.output.messages'] as string)).toEqual([
      { role: 'assistant', parts: [{ type: 'tool_call', id: 'tu_read', name: 'Read', arguments: readInput }] },
    ]);
    expect(JSON.parse(chats[1]!.attributes['gen_ai.output.messages'] as string)).toEqual([
      { role: 'assistant', parts: [{ type: 'text', content: 'The file says hello.' }] },
    ]);
  });
});

describe('tools', () => {
  test('parallel tool calls in one response make one chat span; failures get error status and error.type', async () => {
    const usage = { input_tokens: 10, output_tokens: 1 };
    const { spans } = await run([
      { message: f.init() },
      { advance: 100 },
      // One API response split into two SDK messages that share message.id, one per tool_use block.
      { message: f.assistant('msg_1', [f.toolUse('tu_a', 'Read', { file_path: '/a' })], usage) },
      { message: f.assistant('msg_1', [f.toolUse('tu_b', 'Grep', { pattern: 'x' })], usage) },
      { hook: f.preToolUse('tu_a', 'Read', { file_path: '/a' }) },
      { hook: f.preToolUse('tu_b', 'Grep', { pattern: 'x' }) },
      { advance: 30 },
      { hook: f.postToolUseFailure('tu_a', 'Read', { file_path: '/a' }, 'ENOENT: no such file') },
      { message: f.toolResult('tu_a', 'ENOENT: no such file', { isError: true }) },
      // No PostToolUse hook for tu_b: the span ends on the tool_result block.
      { advance: 20 },
      { message: f.toolResult('tu_b', 'permission denied', { isError: true }) },
      { advance: 100 },
      { message: f.assistant('msg_2', [f.text('Both failed.')], usage) },
      { message: f.result({ [f.MODEL]: { inputTokens: 20, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } }) },
    ]);

    expect(byName(spans, 'chat claude-sonnet-5-5')).toHaveLength(2);
    const chat1 = byName(spans, 'chat claude-sonnet-5-5').find(s => s.attributes['gen_ai.response.id'] === 'msg_1')!;
    expect(chat1.attributes['gen_ai.usage.input_tokens']).toBe(10);

    const read = one(spans, 'execute_tool Read');
    expect(read.status).toBe('error');
    expect(read.attributes['error.type']).toBe('tool_error');
    expect(read.end).toBeCloseTo(seconds(130), 3);

    const grep = one(spans, 'execute_tool Grep');
    expect(grep.status).toBe('error');
    expect(grep.attributes['error.type']).toBe('tool_error');
    expect(grep.end).toBeCloseTo(seconds(150), 3);
  });

  test('an interrupted tool gets error.type interrupted', async () => {
    const { spans } = await run([
      { message: f.assistant('msg_1', [f.toolUse('tu_a', 'Bash', { command: 'sleep 100' })], { input_tokens: 1, output_tokens: 1 }) },
      { hook: f.preToolUse('tu_a', 'Bash', { command: 'sleep 100' }) },
      { hook: f.postToolUseFailure('tu_a', 'Bash', { command: 'sleep 100' }, 'Interrupted', { isInterrupt: true }) },
      { message: f.result({}, { subtype: 'error_during_execution' }) },
    ]);
    const bash = one(spans, 'execute_tool Bash');
    expect(bash.status).toBe('error');
    expect(bash.attributes['error.type']).toBe('interrupted');
  });

  test('a PreToolUse hook that fires before the tool_use message sets the start time', async () => {
    const { spans } = await run([
      { hook: f.preToolUse('tu_a', 'Read', readInput) },
      { advance: 5 },
      { message: f.assistant('msg_1', [f.toolUse('tu_a', 'Read', readInput)], { input_tokens: 1, output_tokens: 1 }) },
      { advance: 100 },
      { hook: f.postToolUse('tu_a', 'Read', readInput, 'ok') },
      { message: f.result({}) },
    ]);
    const tool = one(spans, 'execute_tool Read');
    expect(tool.start).toBeCloseTo(seconds(0), 3);
    expect(tool.end).toBeCloseTo(seconds(105), 3);
  });
});

describe('subagents', () => {
  const agentInput = { subagent_type: 'code-reviewer', description: 'Review', prompt: 'Review src/' };

  function subagentScript(): Step[] {
    const subUsage = { input_tokens: 7, output_tokens: 1, cache_read_input_tokens: 3 };
    return [
      { message: f.init() },
      { advance: 100 },
      { message: f.assistant('msg_main_1', [f.toolUse('tu_agent', 'Agent', agentInput)], { input_tokens: 50, output_tokens: 1 }) },
      { hook: f.preToolUse('tu_agent', 'Agent', agentInput) },
      { advance: 10 },
      { message: f.taskStarted('agent_1', 'tu_agent', 'code-reviewer') },
      // The subagent's PreToolUse arrives before any subagent message.
      { advance: 300 },
      { hook: f.preToolUse('tu_grep', 'Grep', { pattern: 'TODO' }, 'agent_1') },
      { advance: 5 },
      {
        message: f.assistant('msg_sub_1', [f.toolUse('tu_grep', 'Grep', { pattern: 'TODO' })], subUsage, {
          parent: 'tu_agent',
          agentId: 'agent_1',
          model: 'claude-haiku-5-5',
        }),
      },
      { advance: 45 },
      { hook: f.postToolUse('tu_grep', 'Grep', { pattern: 'TODO' }, 'src/a.ts:1', 'agent_1') },
      { message: f.toolResult('tu_grep', 'src/a.ts:1', { parent: 'tu_agent', agentId: 'agent_1' }) },
      { advance: 200 },
      { hook: f.subagentStop('agent_1', 'code-reviewer') },
      { advance: 5 },
      { hook: f.postToolUse('tu_agent', 'Agent', agentInput, { status: 'completed' }) },
      { message: f.toolResult('tu_agent', 'One TODO found.') },
      { advance: 100 },
      { message: f.assistant('msg_main_2', [f.text('One TODO.')], { input_tokens: 60, output_tokens: 1 }) },
      {
        message: f.result({
          [f.MODEL]: { inputTokens: 110, outputTokens: 30, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
          'claude-haiku-5-5': { inputTokens: 7, outputTokens: 12, cacheReadInputTokens: 3, cacheCreationInputTokens: 0 },
        }),
      },
    ];
  }

  test('nests subagent work under the Agent tool call that started it', async () => {
    const { spans } = await run(subagentScript());

    const root = one(spans, 'invoke_agent claude-agent');
    const agentTool = one(spans, 'execute_tool Agent');
    const subagent = one(spans, 'invoke_agent code-reviewer');
    const subChat = one(spans, 'chat claude-haiku-5-5');
    const grep = one(spans, 'execute_tool Grep');

    expect(agentTool.parentSpanId).toBe(root.spanId);
    expect(subagent.parentSpanId).toBe(agentTool.spanId);
    expect(subChat.parentSpanId).toBe(subagent.spanId);
    expect(grep.parentSpanId).toBe(subagent.spanId);
    expect(byName(spans, 'chat claude-sonnet-5-5').every(s => s.parentSpanId === root.spanId)).toBe(true);

    expect(subagent.attributes).toMatchObject({ 'gen_ai.agent.name': 'code-reviewer', 'gen_ai.operation.name': 'invoke_agent' });
    expect(subChat.attributes).toMatchObject({
      'gen_ai.agent.name': 'code-reviewer',
      'gen_ai.request.model': 'claude-haiku-5-5',
      'gen_ai.usage.input_tokens': 10,
      'gen_ai.usage.cache_read.input_tokens': 3,
    });
    expect(grep.attributes['gen_ai.agent.name']).toBe('code-reviewer');
    // The PreToolUse hook came before the subagent's first message, and still sets the start time.
    expect(grep.start).toBeCloseTo(seconds(410), 3);
    expect(grep.end).toBeCloseTo(seconds(460), 3);
    // Subagent span: from the first sign of the subagent (task_started) to SubagentStop.
    expect(subagent.start).toBeCloseTo(seconds(110), 3);
    expect(subagent.end).toBeCloseTo(seconds(660), 3);
    expect(agentTool.end).toBeCloseTo(seconds(665), 3);

    // Root usage sums both models from modelUsage: (110 + 10) input, (30 + 12) output.
    expect(root.attributes).toMatchObject({
      'gen_ai.usage.input_tokens': 120,
      'gen_ai.usage.cache_read.input_tokens': 3,
      'gen_ai.usage.output_tokens': 42,
      'gen_ai.usage.total_tokens': 162,
    });
    // The subagent span carries no usage, so Sentry does not count it twice.
    expect(subagent.attributes).not.toHaveProperty('gen_ai.usage.input_tokens');
  });

  test('ends a subagent span on task_notification when no SubagentStop hook fires', async () => {
    const { spans } = await run([
      { message: f.assistant('m1', [f.toolUse('tu_agent', 'Task', { description: 'x', prompt: 'y' })], { input_tokens: 1, output_tokens: 1 }) },
      { message: f.assistant('m2', [f.toolUse('tu_x', 'Read', readInput)], { input_tokens: 1, output_tokens: 1 }, { parent: 'tu_agent' }) },
      { advance: 40 },
      {
        message: {
          type: 'system',
          subtype: 'task_notification',
          task_id: 'agent_9',
          tool_use_id: 'tu_agent',
          status: 'failed',
          output_file: '',
          summary: '',
          uuid: 'u',
          session_id: f.SESSION_ID,
        } as never,
      },
      { advance: 40 },
      { message: f.result({}) },
    ]);
    // A Task call with no subagent_type gets the built-in general-purpose agent, per the subagents docs.
    const subagent = one(spans, 'invoke_agent general-purpose');
    expect(subagent.status).toBe('error');
    expect(subagent.attributes['error.type']).toBe('failed');
    expect(subagent.end).toBeCloseTo(seconds(40), 3);
  });
});

describe('stream events', () => {
  test('takes output tokens and finish reason from message_delta when partial messages are on', async () => {
    const { spans } = await run([
      { message: f.streamEvent({ type: 'message_start', message: { id: 'msg_1' } }) },
      { advance: 100 },
      { message: f.assistant('msg_1', [f.text('Hi')], { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 90 }) },
      { message: f.streamEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 37 } }) },
      { message: f.streamEvent({ type: 'message_stop' }) },
      { message: f.result({}) },
    ]);
    const chat = one(spans, 'chat claude-sonnet-5-5');
    expect(chat.attributes).toMatchObject({
      'gen_ai.usage.input_tokens': 100,
      'gen_ai.usage.output_tokens': 37,
      'gen_ai.usage.total_tokens': 137,
      'gen_ai.response.finish_reasons': '["end_turn"]',
      'gen_ai.response.streaming': true,
    });
  });

  test('a `requesting` status sets the chat start, and message_start gives the time to first chunk', async () => {
    const requesting = { type: 'system', subtype: 'status', status: 'requesting', session_id: f.SESSION_ID, uuid: 'u-status' };
    const { spans } = await run([
      { advance: 3000 },
      { message: requesting as never },
      { advance: 800 },
      { message: f.streamEvent({ type: 'message_start', message: { id: 'msg_1' } }) },
      { advance: 200 },
      { message: f.assistant('msg_1', [f.text('Hi')], { input_tokens: 10, output_tokens: 1 }) },
      { message: f.streamEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }) },
      { message: f.result({}) },
    ]);
    const chat = one(spans, 'chat claude-sonnet-5-5');
    // The 3 s before the request went out (CLI startup) are not part of the chat span.
    expect(chat.start).toBeCloseTo(seconds(3000), 3);
    expect(chat.end).toBeCloseTo(seconds(4000), 3);
    expect(chat.attributes['gen_ai.response.time_to_first_chunk']).toBeCloseTo(0.8, 3);
  });

  test('without stream events a chat span has no streaming attributes', async () => {
    const { spans } = await run([
      { message: f.assistant('msg_1', [f.text('Hi')], { input_tokens: 10, output_tokens: 1 }) },
      { message: f.result({}) },
    ]);
    const chat = one(spans, 'chat claude-sonnet-5-5');
    expect(chat.attributes).not.toHaveProperty('gen_ai.response.streaming');
    expect(chat.attributes).not.toHaveProperty('gen_ai.response.time_to_first_chunk');
    expect(chat.attributes).not.toHaveProperty('gen_ai.usage.output_tokens');
  });
});

describe('errors and early exit', () => {
  test('an error result marks the root span', async () => {
    const { spans } = await run([
      { message: f.init() },
      { message: f.result({}, { subtype: 'error_max_turns' }) },
    ]);
    const root = one(spans, 'invoke_agent claude-agent');
    expect(root.status).toBe('error');
    expect(root.attributes['error.type']).toBe('error_max_turns');
  });

  test('a thrown error ends every open span and is rethrown', async () => {
    const { queryFn } = fakeQuery(
      [
        { message: f.assistant('m1', [f.toolUse('tu_a', 'Bash', { command: 'make' })], { input_tokens: 1, output_tokens: 1 }) },
        { advance: 10 },
        { throw: new TypeError('CLI exited') },
      ],
      advance,
    );
    const traced = instrumentQuery(queryFn, { parentSpan: null });
    await expect(async () => {
      for await (const _ of traced({ prompt: 'x' })) {
        // consume
      }
    }).rejects.toThrow('CLI exited');

    const spans = await receivedSpans();
    const root = one(spans, 'invoke_agent claude-agent');
    expect(root.status).toBe('error');
    expect(root.attributes['error.type']).toBe('TypeError');
    // The tool never reported back. It ends as `cancelled`, which Sentry's streamed spans report as `ok`.
    const bash = one(spans, 'execute_tool Bash');
    expect(bash.status).toBe('ok');
    expect(bash.attributes).not.toHaveProperty('error.type');
    expect(bash.end).toBeCloseTo(seconds(10), 3);
    expect(one(spans, 'chat claude-sonnet-5-5').end).toBeCloseTo(seconds(0), 3);
  });

  test('breaking out of the loop closes the SDK iterator and ends the spans', async () => {
    const { queryFn, calls } = fakeQuery(singleToolScript(), advance);
    const traced = instrumentQuery(queryFn, { parentSpan: null });
    for await (const message of traced({ prompt: 'x' })) {
      if (message.type === 'assistant') break;
    }
    expect(calls.returned).toBe(true);
    const spans = await receivedSpans();
    expect(one(spans, 'invoke_agent claude-agent').status).toBe('ok');
    // Stopped after the first assistant message: the Read call was open and ends as cancelled (sent as `ok`).
    const read = one(spans, 'execute_tool Read');
    expect(read.status).toBe('ok');
    expect(read.attributes).not.toHaveProperty('error.type');
  });
});

describe('wrapper', () => {
  test('passes other Query methods through to the SDK query', async () => {
    const { queryFn, calls } = fakeQuery([], advance);
    const traced = instrumentQuery(queryFn, { parentSpan: null })({ prompt: 'x' });
    await traced.interrupt();
    expect(calls.interrupted).toBe(true);
    for await (const _ of traced) {
      // drain
    }
  });

  test('adds its hooks after the user hooks and keeps the other options', async () => {
    const userHook: HookCallback = async () => ({});
    const { queryFn, calls } = fakeQuery([], advance);
    const traced = instrumentQuery(queryFn, { parentSpan: null });
    for await (const _ of traced({ prompt: 'x', options: { model: 'opus', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [userHook] }] } } })) {
      // drain
    }
    expect(calls.options?.model).toBe('opus');
    const preToolUse = calls.options?.hooks?.PreToolUse ?? [];
    expect(preToolUse).toHaveLength(2);
    expect(preToolUse[0]).toEqual({ matcher: 'Bash', hooks: [userHook] });
    expect(calls.options?.hooks?.PostToolUseFailure).toHaveLength(1);
    expect(calls.options?.hooks?.SubagentStop).toHaveLength(1);
  });

  const streamScript = (): Step[] => [
    { message: f.streamEvent({ type: 'message_start', message: { id: 'msg_1' } }) },
    { message: f.assistant('msg_1', [f.text('Hi')], { input_tokens: 10, output_tokens: 1 }) },
    { message: f.streamEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }) },
    { message: f.result({}) },
  ];

  async function runWith(options: Record<string, unknown> | undefined, instrumentOptions = {}) {
    const { queryFn, calls } = fakeQuery(streamScript(), advance);
    const traced = instrumentQuery(queryFn, { parentSpan: null, ...instrumentOptions });
    const types: string[] = [];
    for await (const message of traced({ prompt: 'x', ...(options ? { options } : {}) })) types.push(message.type);
    return { calls, types, spans: await receivedSpans() };
  }

  test('by default turns includePartialMessages on, hides the stream events and reports output tokens', async () => {
    const { calls, types, spans } = await runWith(undefined);
    expect(calls.options?.includePartialMessages).toBe(true);
    expect(types).toEqual(['assistant', 'result']);
    expect(one(spans, 'chat claude-sonnet-5-5').attributes['gen_ai.usage.output_tokens']).toBe(7);
  });

  test('a caller who sets includePartialMessages keeps the stream events', async () => {
    const { calls, types } = await runWith({ includePartialMessages: true });
    expect(calls.options?.includePartialMessages).toBe(true);
    expect(types).toEqual(['stream_event', 'assistant', 'stream_event', 'result']);
  });

  test('an explicit includePartialMessages: false and streamUsage: false are left alone', async () => {
    expect((await runWith({ includePartialMessages: false })).calls.options?.includePartialMessages).toBe(false);
    const off = await runWith({}, { streamUsage: false });
    expect(off.calls.options).not.toHaveProperty('includePartialMessages');
    expect(off.types).toEqual(['stream_event', 'assistant', 'stream_event', 'result']);
  });

  test('a message the tracer cannot handle does not break the run', async () => {
    const broken = { type: 'assistant', message: null, parent_tool_use_id: null, session_id: f.SESSION_ID, uuid: 'u-broken' };
    const { queryFn } = fakeQuery([{ message: broken as never }, { message: f.result({}) }], advance);
    const traced = instrumentQuery(queryFn, { parentSpan: null });
    const types: string[] = [];
    for await (const message of traced({ prompt: 'x' })) types.push(message.type);
    expect(types).toEqual(['assistant', 'result']);
    expect(one(await receivedSpans(), 'invoke_agent claude-agent').status).toBe('ok');
  });

  test('mergeHooks leaves the input untouched', () => {
    const user = { Stop: [{ hooks: [] }] };
    const merged = mergeHooks(user, { Stop: [{ hooks: [] }] });
    expect(user.Stop).toHaveLength(1);
    expect(merged?.Stop).toHaveLength(2);
  });
});

describe('drop-in query', () => {
  test('claude-agent-sentry/query exports a wrapped query()', async () => {
    const dropIn = await import('../src/query.js');
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    expect(typeof dropIn.query).toBe('function');
    expect(dropIn.query).not.toBe(sdk.query);
  });
});
