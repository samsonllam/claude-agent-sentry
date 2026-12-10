/**
 * HAND-WRITTEN FIXTURES. Nothing in this file was recorded from a live Claude Agent SDK run.
 *
 * The message and hook shapes follow the TypeScript types in @anthropic-ai/claude-agent-sdk 0.3.341 (sdk.d.ts)
 * and the SDK docs on cost tracking and subagents, as read on 2026-12-11. Field values, token counts, ids and the
 * order of hooks relative to messages are made up. A test that passes on these fixtures shows that the mapping
 * does what it was written to do. It is not evidence that a live run produces these messages in this order.
 */
import type { HookInput, SDKMessage } from '@anthropic-ai/claude-agent-sdk';

export const SESSION_ID = 'session-fixture-1';
export const MODEL = 'claude-sonnet-5-5';

const base = { session_id: SESSION_ID, transcript_path: '/tmp/fixture.jsonl', cwd: '/tmp' };

export function init(model = MODEL): SDKMessage {
  return {
    type: 'system',
    subtype: 'init',
    model,
    session_id: SESSION_ID,
    uuid: 'uuid-init',
    tools: ['Read', 'Grep', 'Agent'],
    cwd: '/tmp',
  } as unknown as SDKMessage;
}

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export function assistant(
  messageId: string,
  content: unknown[],
  usage: Usage,
  extra: { parent?: string; agentId?: string; model?: string; error?: string } = {},
): SDKMessage {
  return {
    type: 'assistant',
    message: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      model: extra.model ?? MODEL,
      content,
      stop_reason: null,
      usage,
    },
    parent_tool_use_id: extra.parent ?? null,
    ...(extra.agentId ? { agent_id: extra.agentId } : {}),
    ...(extra.error ? { error: extra.error } : {}),
    uuid: `uuid-${messageId}-${Math.random()}`,
    session_id: SESSION_ID,
  } as unknown as SDKMessage;
}

export function text(value: string) {
  return { type: 'text', text: value };
}

export function toolUse(id: string, name: string, input: unknown) {
  return { type: 'tool_use', id, name, input };
}

export function toolResult(
  toolUseId: string,
  content: unknown,
  extra: { isError?: boolean; parent?: string; agentId?: string } = {},
): SDKMessage {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content, ...(extra.isError ? { is_error: true } : {}) }],
    },
    parent_tool_use_id: extra.parent ?? null,
    ...(extra.agentId ? { agent_id: extra.agentId } : {}),
    uuid: `uuid-result-${toolUseId}`,
    session_id: SESSION_ID,
  } as unknown as SDKMessage;
}

export function taskStarted(taskId: string, toolUseId: string, subagentType?: string): SDKMessage {
  return {
    type: 'system',
    subtype: 'task_started',
    task_id: taskId,
    tool_use_id: toolUseId,
    description: 'fixture task',
    ...(subagentType ? { subagent_type: subagentType } : {}),
    uuid: `uuid-task-${taskId}`,
    session_id: SESSION_ID,
  } as unknown as SDKMessage;
}

export function streamEvent(event: unknown, parent: string | null = null): SDKMessage {
  return {
    type: 'stream_event',
    event,
    parent_tool_use_id: parent,
    uuid: `uuid-stream-${Math.random()}`,
    session_id: SESSION_ID,
  } as unknown as SDKMessage;
}

export interface ModelUsageFixture {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  thinkingTokens?: number;
}

export function result(
  modelUsage: Record<string, ModelUsageFixture>,
  extra: { subtype?: string; isError?: boolean; cost?: number; result?: string } = {},
): SDKMessage {
  const subtype = extra.subtype ?? 'success';
  const full: Record<string, unknown> = {};
  for (const [model, usage] of Object.entries(modelUsage)) {
    full[model] = { webSearchRequests: 0, costUSD: 0, contextWindow: 200000, maxOutputTokens: 64000, ...usage };
  }
  return {
    type: 'result',
    subtype,
    is_error: extra.isError ?? subtype !== 'success',
    duration_ms: 1000,
    duration_api_ms: 800,
    num_turns: 2,
    stop_reason: 'end_turn',
    total_cost_usd: extra.cost ?? 0.0123,
    usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    modelUsage: full,
    permission_denials: [],
    ...(subtype === 'success' ? { result: extra.result ?? 'Done.' } : { errors: ['fixture error'] }),
    uuid: 'uuid-result',
    session_id: SESSION_ID,
  } as unknown as SDKMessage;
}

export function preToolUse(toolUseId: string, toolName: string, toolInput: unknown, agentId?: string): HookInput {
  return {
    ...base,
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: toolUseId,
    ...(agentId ? { agent_id: agentId } : {}),
  } as HookInput;
}

export function postToolUse(toolUseId: string, toolName: string, toolInput: unknown, response: unknown, agentId?: string): HookInput {
  return {
    ...base,
    hook_event_name: 'PostToolUse',
    tool_name: toolName,
    tool_input: toolInput,
    tool_response: response,
    tool_use_id: toolUseId,
    ...(agentId ? { agent_id: agentId } : {}),
  } as HookInput;
}

export function postToolUseFailure(
  toolUseId: string,
  toolName: string,
  toolInput: unknown,
  error: string,
  extra: { agentId?: string; isInterrupt?: boolean } = {},
): HookInput {
  return {
    ...base,
    hook_event_name: 'PostToolUseFailure',
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: toolUseId,
    error,
    ...(extra.isInterrupt ? { is_interrupt: true } : {}),
    ...(extra.agentId ? { agent_id: extra.agentId } : {}),
  } as HookInput;
}

export function subagentStop(agentId: string, agentType: string): HookInput {
  return {
    ...base,
    hook_event_name: 'SubagentStop',
    stop_hook_active: false,
    agent_id: agentId,
    agent_transcript_path: '/tmp/agent.jsonl',
    agent_type: agentType,
  } as HookInput;
}
