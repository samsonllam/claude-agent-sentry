import { SPAN_STATUS_ERROR, startInactiveSpan } from '@sentry/core';
import type { Span, SpanAttributes } from '@sentry/core';
import type {
  HookCallbackMatcher,
  HookEvent,
  HookInput,
  HookJSONOutput,
  ModelUsage,
  SDKMessage,
} from '@anthropic-ai/claude-agent-sdk';
import {
  ERROR_TYPE,
  GEN_AI_AGENT_NAME,
  GEN_AI_CONVERSATION_ID,
  GEN_AI_COST_TOTAL_TOKENS,
  GEN_AI_INPUT_MESSAGES,
  GEN_AI_OPERATION_NAME,
  GEN_AI_OUTPUT_MESSAGES,
  GEN_AI_PROVIDER_NAME,
  GEN_AI_REQUEST_MODEL,
  GEN_AI_RESPONSE_FINISH_REASONS,
  GEN_AI_RESPONSE_ID,
  GEN_AI_RESPONSE_MODEL,
  GEN_AI_RESPONSE_STREAMING,
  GEN_AI_RESPONSE_TIME_TO_FIRST_CHUNK,
  GEN_AI_TOOL_CALL_ARGUMENTS,
  GEN_AI_TOOL_CALL_ID,
  GEN_AI_TOOL_CALL_RESULT,
  GEN_AI_TOOL_NAME,
  GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS,
  GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
  GEN_AI_USAGE_INPUT_TOKENS,
  GEN_AI_USAGE_OUTPUT_TOKENS,
  GEN_AI_USAGE_REASONING_OUTPUT_TOKENS,
  GEN_AI_USAGE_TOTAL_TOKENS,
  OP_CHAT,
  OP_EXECUTE_TOOL,
  OP_INVOKE_AGENT,
  ORIGIN,
  SENTRY_ORIGIN,
} from './attributes.js';

export interface ClaudeAgentTracerOptions {
  /** Name of the top-level agent, used in `invoke_agent {name}` and `gen_ai.agent.name`. Default `claude-agent`. */
  agentName?: string;
  /** Record the prompt and tool arguments. Off by default: they can contain personal or secret data. */
  recordInputs?: boolean;
  /** Record model output and tool results. Off by default: they can contain personal or secret data. */
  recordOutputs?: boolean;
  /** `gen_ai.provider.name`. Default `anthropic`. Set it when the SDK runs against another provider, such as Bedrock. */
  providerName?: string;
  /** Parent of the `invoke_agent` span. Default: the active span. `null` starts a new trace. */
  parentSpan?: Span | null;
  /** Clock in epoch milliseconds. For tests. */
  now?: () => number;
}

/** Tool names the SDK uses for subagent calls. The docs say to match both: `Agent` today, `Task` before v2.1.63. */
const SUBAGENT_TOOL_NAMES = new Set(['Agent', 'Task']);

interface AgentContext {
  span: Span;
  agentName: string;
  /** Model the context asked for, when known. */
  requestModel?: string;
  /** When the next model request in this context can start: run start, last tool result, or end of the last turn. */
  readyAt: number;
  lastActivityAt: number;
  currentChat?: ChatState;
  ended: boolean;
}

interface ChatState {
  span: Span;
  messageId: string;
  context: AgentContext;
  startedAt: number;
  lastChunkAt: number;
  /** Sentry-style input total (cache included), once known. */
  inputTokens?: number;
  outputParts: unknown[];
  stopReason?: string;
}

interface ToolState {
  span: Span;
  toolUseId: string;
  name: string;
  context: AgentContext;
  ended: boolean;
  /** For subagent tools: the agent type from the tool input. */
  subagentType?: string;
}

interface StreamUsage {
  /** When `message_start` arrived: the first chunk of the response. */
  firstChunkAt?: number;
  outputTokens?: number;
  stopReason?: string;
}

/**
 * Maps a Claude Agent SDK run to Sentry agent spans.
 *
 * Feed it every message from `query()` with `handleMessage()`, pass `hooks()` into the query options, and call
 * `finish()` when the run is over. `instrumentQuery()` does all three for you.
 *
 * Span tree:
 *   invoke_agent {agentName}
 *     chat {model}                 one per model response (one `message.id`)
 *     execute_tool {tool}          one per tool call
 *       invoke_agent {subagent}    for Agent/Task tool calls
 *         chat {model}
 *         execute_tool {tool}
 */
export class ClaudeAgentTracer {
  readonly rootSpan: Span;

  private readonly options: Required<Omit<ClaudeAgentTracerOptions, 'parentSpan' | 'now'>>;
  private readonly now: () => number;
  private readonly root: AgentContext;
  private conversationId?: string;
  private finished = false;

  /** Subagent contexts by the tool_use_id of the Agent/Task call that started them. */
  private readonly subagents = new Map<string, AgentContext>();
  /** Subagent `agent_id` (= task_id) to the tool_use_id that started it. */
  private readonly agentIdToToolUseId = new Map<string, string>();
  private readonly subagentTypes = new Map<string, string>();
  private readonly tools = new Map<string, ToolState>();
  /** PreToolUse calls from a subagent whose context is not known yet: start time by tool_use_id. */
  private readonly pendingToolStarts = new Map<string, number>();
  /** Usage from `message_delta` stream events, by message id. Only present with `includePartialMessages`. */
  private readonly streamUsage = new Map<string, StreamUsage>();
  /** Message id of the response being streamed in each context, keyed by parent_tool_use_id ('' for the root). */
  private readonly streamingMessageIds = new Map<string, string>();
  /**
   * Response ids whose input tokens are already on a chat span. If one response ever ends up on two chat spans,
   * only the first carries its tokens, so Sentry does not count them twice.
   */
  private readonly countedResponseIds = new Set<string>();
  /** Tool calls the permission system refused, by tool_use_id. Their spans get `error.type` `permission_denied`. */
  private readonly deniedToolUseIds = new Set<string>();

  constructor(options: ClaudeAgentTracerOptions = {}, prompt?: unknown) {
    this.options = {
      agentName: options.agentName ?? 'claude-agent',
      recordInputs: options.recordInputs ?? false,
      recordOutputs: options.recordOutputs ?? false,
      providerName: options.providerName ?? 'anthropic',
    };
    this.now = options.now ?? Date.now;

    const startedAt = this.now();
    const attributes: SpanAttributes = {
      [SENTRY_ORIGIN]: ORIGIN,
      [GEN_AI_OPERATION_NAME]: 'invoke_agent',
      [GEN_AI_PROVIDER_NAME]: this.options.providerName,
      [GEN_AI_AGENT_NAME]: this.options.agentName,
    };
    if (this.options.recordInputs && typeof prompt === 'string') {
      attributes[GEN_AI_INPUT_MESSAGES] = JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: prompt }] }]);
    }
    this.rootSpan = startInactiveSpan({
      name: `invoke_agent ${this.options.agentName}`,
      op: OP_INVOKE_AGENT,
      startTime: startedAt,
      attributes,
      ...(options.parentSpan !== undefined ? { parentSpan: options.parentSpan } : {}),
    });
    this.root = {
      span: this.rootSpan,
      agentName: this.options.agentName,
      readyAt: startedAt,
      lastActivityAt: startedAt,
      ended: false,
    };
  }

  /** Hook callbacks to merge into `options.hooks` of `query()`. They only observe and always return `{}`. */
  hooks(): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
    const callback = async (input: HookInput): Promise<HookJSONOutput> => {
      try {
        this.handleHook(input);
      } catch {
        // Tracing must never break the agent run.
      }
      return {};
    };
    const matcher: HookCallbackMatcher = { hooks: [callback] };
    return {
      PreToolUse: [matcher],
      PostToolUse: [matcher],
      PostToolUseFailure: [matcher],
      SubagentStop: [matcher],
    };
  }

  handleHook(input: HookInput): void {
    if (this.finished) return;
    const at = this.now();
    switch (input.hook_event_name) {
      case 'PreToolUse': {
        const context = this.contextForAgentId(input.agent_id, at);
        if (input.agent_id && !context) {
          // A subagent's tool, but no message has told us which Agent call the subagent belongs to yet.
          this.pendingToolStarts.set(input.tool_use_id, at);
          return;
        }
        this.ensureTool(input.tool_use_id, input.tool_name, input.tool_input, context ?? this.root, at);
        return;
      }
      case 'PostToolUse': {
        const tool = this.toolForHook(input.tool_use_id, input.tool_name, input.tool_input, input.agent_id, at);
        this.endTool(tool, at, { result: input.tool_response });
        return;
      }
      case 'PostToolUseFailure': {
        const tool = this.toolForHook(input.tool_use_id, input.tool_name, input.tool_input, input.agent_id, at);
        this.endTool(tool, at, { error: input.is_interrupt ? 'interrupted' : 'tool_error', result: input.error });
        return;
      }
      case 'SubagentStop': {
        const toolUseId = this.agentIdToToolUseId.get(input.agent_id);
        const context = toolUseId ? this.subagents.get(toolUseId) : undefined;
        if (context) this.endContext(context, at);
        return;
      }
      default:
        return;
    }
  }

  handleMessage(message: SDKMessage): void {
    if (this.finished) return;
    const at = this.now();
    if ('session_id' in message && typeof message.session_id === 'string') {
      this.setConversationId(message.session_id);
    }

    switch (message.type) {
      case 'system':
        this.handleSystemMessage(message, at);
        return;
      case 'assistant':
        this.handleAssistantMessage(message, at);
        return;
      case 'user':
        this.handleUserMessage(message, at);
        return;
      case 'stream_event':
        this.handleStreamEvent(message, at);
        return;
      case 'result':
        this.handleResult(message, at);
        return;
      default:
        return;
    }
  }

  /** Ends every open span. Pass the error if the run threw. Safe to call more than once. */
  finish(error?: unknown): void {
    if (this.finished) return;
    const at = this.now();

    for (const context of [this.root, ...this.subagents.values()]) {
      if (context.currentChat) this.endChat(context.currentChat);
    }
    for (const tool of this.tools.values()) {
      if (!tool.ended) {
        // The run ended before the tool reported back, so its outcome is unknown. Sentry reports a `cancelled`
        // span as `ok` in streamed spans, so it does not count as a tool error.
        tool.span.setStatus({ code: SPAN_STATUS_ERROR, message: 'cancelled' });
        tool.ended = true;
        tool.span.end(at);
      }
    }
    for (const context of this.subagents.values()) {
      this.endContext(context, context.lastActivityAt);
    }

    if (error !== undefined) {
      this.rootSpan.setStatus({ code: SPAN_STATUS_ERROR, message: 'internal_error' });
      this.rootSpan.setAttribute(ERROR_TYPE, errorType(error));
    }
    this.finished = true;
    this.root.ended = true;
    this.rootSpan.end(at);
  }

  // --- messages ---

  private handleSystemMessage(message: Extract<SDKMessage, { type: 'system' }>, at: number): void {
    switch (message.subtype) {
      case 'init':
        this.root.requestModel ??= message.model;
        return;
      case 'status':
        // `requesting` marks the moment the main agent's next model request goes out. It is a better start for the
        // next chat span than the last tool result, and for the first one it leaves the CLI's startup time out
        // (3.7 s in the first recorded run).
        if (message.status === 'requesting') this.root.readyAt = Math.max(this.root.readyAt, at);
        return;
      case 'permission_denied': {
        // A refused tool call never runs, so no PostToolUse or PostToolUseFailure hook fires for it. The refusal
        // reaches the model as an error tool_result. It gets its own error type so that a wrong permission rule
        // can be told apart from a tool that ran and failed.
        this.deniedToolUseIds.add(message.tool_use_id);
        const tool = this.tools.get(message.tool_use_id);
        if (tool) this.endTool(tool, at, { error: 'permission_denied', result: message.message });
        return;
      }
      case 'task_started':
        if (message.tool_use_id) {
          this.agentIdToToolUseId.set(message.task_id, message.tool_use_id);
          if (message.subagent_type) this.subagentTypes.set(message.tool_use_id, message.subagent_type);
          // task_started also covers background shell commands; only an Agent/Task call starts a subagent.
          const tool = this.tools.get(message.tool_use_id);
          if (tool && SUBAGENT_TOOL_NAMES.has(tool.name)) this.subagentContext(message.tool_use_id, at);
        }
        return;
      case 'task_notification': {
        const toolUseId = message.tool_use_id ?? this.agentIdToToolUseId.get(message.task_id);
        const context = toolUseId ? this.subagents.get(toolUseId) : undefined;
        if (!context) return;
        if (message.status !== 'completed') {
          context.span.setStatus({ code: SPAN_STATUS_ERROR, message: 'internal_error' });
          context.span.setAttribute(ERROR_TYPE, message.status);
        }
        this.endContext(context, at);
        return;
      }
      default:
        return;
    }
  }

  private handleAssistantMessage(message: Extract<SDKMessage, { type: 'assistant' }>, at: number): void {
    const context = this.contextForMessage(message.parent_tool_use_id, message.agent_id, at);
    if (!context) return;
    context.lastActivityAt = at;

    const apiMessage = message.message as unknown as ApiMessage;
    const messageId = typeof apiMessage.id === 'string' ? apiMessage.id : message.uuid;

    let chat = context.currentChat;
    if (chat && chat.messageId !== messageId) {
      this.endChat(chat);
      chat = undefined;
    }
    if (!chat) chat = this.startChat(context, messageId, apiMessage);
    chat.lastChunkAt = at;

    if (chat.inputTokens === undefined && apiMessage.usage && !this.countedResponseIds.has(messageId)) {
      this.countedResponseIds.add(messageId);
      // Per the SDK cost-tracking docs, every message of one response carries the same usage, and its input and
      // cache counts are accurate. Its output_tokens is a placeholder, so it is not used here.
      const usage = inputUsageAttributes(apiMessage.usage);
      chat.span.setAttributes(usage);
      chat.inputTokens = usage[GEN_AI_USAGE_INPUT_TOKENS] as number;
    }
    if (typeof apiMessage.stop_reason === 'string') chat.stopReason = apiMessage.stop_reason;
    if (message.error) {
      chat.span.setStatus({ code: SPAN_STATUS_ERROR, message: 'internal_error' });
      chat.span.setAttribute(ERROR_TYPE, message.error);
    }

    for (const block of asArray(apiMessage.content)) {
      if (this.options.recordOutputs) {
        const part = toOutputPart(block);
        if (part) chat.outputParts.push(part);
      }
      if (isRecord(block) && block.type === 'tool_use' && typeof block.id === 'string') {
        this.ensureTool(block.id, String(block.name), block.input, context, at);
      }
    }
  }

  private handleUserMessage(message: Extract<SDKMessage, { type: 'user' }>, at: number): void {
    const context = this.contextForMessage(message.parent_tool_use_id, (message as { agent_id?: string }).agent_id, at);
    const content = (message.message as { content?: unknown }).content;
    let sawToolResult = false;
    for (const block of asArray(content)) {
      if (!isRecord(block) || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
      sawToolResult = true;
      const tool = this.tools.get(block.tool_use_id);
      if (tool && !tool.ended) {
        this.endTool(tool, at, {
          ...(block.is_error === true
            ? { error: this.deniedToolUseIds.has(block.tool_use_id) ? 'permission_denied' : 'tool_error' }
            : {}),
          result: block.content,
        });
      }
    }
    if (context && sawToolResult) {
      // The open chat is not ended here. The SDK runs a tool while the response that asked for it is still
      // streaming, so more of that response (another tool_use block, then message_delta) can arrive after this
      // tool_result. Seen in a live run (FINDINGS.md, 2026-12-11). The chat ends when the next response, the
      // result or the end of the run arrives; its end time is its last message either way.
      context.readyAt = at;
      context.lastActivityAt = at;
    }
  }

  private handleStreamEvent(message: Extract<SDKMessage, { type: 'stream_event' }>, at: number): void {
    const key = message.parent_tool_use_id ?? '';
    const event = message.event as unknown as { type: string; message?: { id?: string }; usage?: { output_tokens?: number }; delta?: { stop_reason?: string | null } };
    if (event.type === 'message_start' && event.message?.id) {
      this.streamingMessageIds.set(key, event.message.id);
      this.streamUsage.set(event.message.id, { firstChunkAt: at });
      return;
    }
    if (event.type === 'message_delta') {
      const messageId = this.streamingMessageIds.get(key);
      if (!messageId) return;
      const usage = this.streamUsage.get(messageId) ?? {};
      if (typeof event.usage?.output_tokens === 'number') usage.outputTokens = event.usage.output_tokens;
      if (typeof event.delta?.stop_reason === 'string') usage.stopReason = event.delta.stop_reason;
      this.streamUsage.set(messageId, usage);
      const context = message.parent_tool_use_id ? this.subagents.get(message.parent_tool_use_id) : this.root;
      if (context) context.lastActivityAt = at;
    }
  }

  private handleResult(message: Extract<SDKMessage, { type: 'result' }>, at: number): void {
    if (this.root.currentChat) this.endChat(this.root.currentChat);
    this.root.lastActivityAt = at;

    // modelUsage covers the whole run, subagents included; `usage` leaves subagents out. In streaming input mode
    // each result carries the running total, so the latest result overwrites the earlier one.
    this.rootSpan.setAttributes(modelUsageAttributes(message.modelUsage));
    if (typeof message.total_cost_usd === 'number') {
      // The SDK's own client-side estimate, not billing data.
      this.rootSpan.setAttribute(GEN_AI_COST_TOTAL_TOKENS, message.total_cost_usd);
    }
    if (message.subtype !== 'success' || message.is_error) {
      this.rootSpan.setStatus({ code: SPAN_STATUS_ERROR, message: 'internal_error' });
      this.rootSpan.setAttribute(ERROR_TYPE, message.subtype === 'success' ? 'error_result' : message.subtype);
    } else if (this.options.recordOutputs && typeof message.result === 'string') {
      this.rootSpan.setAttribute(
        GEN_AI_OUTPUT_MESSAGES,
        JSON.stringify([{ role: 'assistant', parts: [{ type: 'text', content: message.result }] }]),
      );
    }
  }

  // --- spans ---

  private startChat(context: AgentContext, messageId: string, apiMessage: ApiMessage): ChatState {
    const responseModel = typeof apiMessage.model === 'string' ? apiMessage.model : undefined;
    const requestModel = context.requestModel ?? responseModel ?? 'unknown';
    const attributes: SpanAttributes = {
      [SENTRY_ORIGIN]: ORIGIN,
      [GEN_AI_OPERATION_NAME]: 'chat',
      [GEN_AI_PROVIDER_NAME]: this.options.providerName,
      [GEN_AI_AGENT_NAME]: context.agentName,
      [GEN_AI_REQUEST_MODEL]: requestModel,
      [GEN_AI_RESPONSE_ID]: messageId,
      ...this.conversationAttribute(),
    };
    if (responseModel) attributes[GEN_AI_RESPONSE_MODEL] = responseModel;

    const span = startInactiveSpan({
      name: `chat ${requestModel}`,
      op: OP_CHAT,
      parentSpan: context.span,
      // The request started when the context became ready: run start, the last tool result, or the previous turn.
      startTime: context.readyAt,
      attributes,
    });
    const chat: ChatState = {
      span,
      messageId,
      context,
      startedAt: context.readyAt,
      lastChunkAt: context.readyAt,
      outputParts: [],
    };
    context.currentChat = chat;
    return chat;
  }

  private endChat(chat: ChatState): void {
    const context = chat.context;
    if (context.currentChat === chat) context.currentChat = undefined;

    const streamed = this.streamUsage.get(chat.messageId);
    if (streamed) {
      chat.span.setAttribute(GEN_AI_RESPONSE_STREAMING, true);
      if (streamed.firstChunkAt !== undefined && streamed.firstChunkAt >= chat.startedAt) {
        chat.span.setAttribute(GEN_AI_RESPONSE_TIME_TO_FIRST_CHUNK, (streamed.firstChunkAt - chat.startedAt) / 1000);
      }
    }
    if (streamed?.outputTokens !== undefined) {
      chat.span.setAttribute(GEN_AI_USAGE_OUTPUT_TOKENS, streamed.outputTokens);
      if (chat.inputTokens !== undefined) {
        chat.span.setAttribute(GEN_AI_USAGE_TOTAL_TOKENS, chat.inputTokens + streamed.outputTokens);
      }
    }
    const stopReason = streamed?.stopReason ?? chat.stopReason;
    if (stopReason) chat.span.setAttribute(GEN_AI_RESPONSE_FINISH_REASONS, JSON.stringify([stopReason]));
    if (this.options.recordOutputs && chat.outputParts.length > 0) {
      chat.span.setAttribute(GEN_AI_OUTPUT_MESSAGES, JSON.stringify([{ role: 'assistant', parts: chat.outputParts }]));
    }
    this.streamUsage.delete(chat.messageId);
    context.readyAt = Math.max(context.readyAt, chat.lastChunkAt);
    chat.span.end(chat.lastChunkAt);
  }

  private ensureTool(toolUseId: string, name: string, input: unknown, context: AgentContext, at: number): ToolState {
    const existing = this.tools.get(toolUseId);
    if (existing) return existing;
    // A PreToolUse hook may have fired before we knew which context the tool belongs to. Its time is the start.
    const pendingAt = this.pendingToolStarts.get(toolUseId);
    if (pendingAt !== undefined) {
      this.pendingToolStarts.delete(toolUseId);
      at = Math.min(at, pendingAt);
    }

    const attributes: SpanAttributes = {
      [SENTRY_ORIGIN]: ORIGIN,
      [GEN_AI_OPERATION_NAME]: 'execute_tool',
      [GEN_AI_TOOL_NAME]: name,
      [GEN_AI_TOOL_CALL_ID]: toolUseId,
      [GEN_AI_AGENT_NAME]: context.agentName,
      ...this.conversationAttribute(),
    };
    if (this.options.recordInputs && input !== undefined) attributes[GEN_AI_TOOL_CALL_ARGUMENTS] = stringify(input);

    const tool: ToolState = {
      span: startInactiveSpan({
        name: `execute_tool ${name}`,
        op: OP_EXECUTE_TOOL,
        parentSpan: context.span,
        startTime: at,
        attributes,
      }),
      toolUseId,
      name,
      context,
      ended: false,
    };
    if (SUBAGENT_TOOL_NAMES.has(name) && isRecord(input) && typeof input.subagent_type === 'string') {
      tool.subagentType = input.subagent_type;
    }
    this.tools.set(toolUseId, tool);
    context.lastActivityAt = Math.max(context.lastActivityAt, at);
    return tool;
  }

  private toolForHook(toolUseId: string, name: string, input: unknown, agentId: string | undefined, at: number): ToolState {
    const existing = this.tools.get(toolUseId);
    if (existing) return existing;
    // No tool_use block and no PreToolUse in a known context: fall back to the root rather than lose the span.
    const context = this.contextForAgentId(agentId, at) ?? this.root;
    return this.ensureTool(toolUseId, name, input, context, at);
  }

  private endTool(tool: ToolState, at: number, outcome: { error?: string; result?: unknown }): void {
    if (tool.ended) return;
    tool.ended = true;
    if (outcome.error) {
      tool.span.setStatus({ code: SPAN_STATUS_ERROR, message: 'internal_error' });
      tool.span.setAttribute(ERROR_TYPE, outcome.error);
    }
    if (this.options.recordOutputs && outcome.result !== undefined) {
      tool.span.setAttribute(GEN_AI_TOOL_CALL_RESULT, stringify(outcome.result));
    }
    tool.context.lastActivityAt = Math.max(tool.context.lastActivityAt, at);
    tool.span.end(at);
  }

  private endContext(context: AgentContext, at: number): void {
    if (context.ended) return;
    if (context.currentChat) this.endChat(context.currentChat);
    context.ended = true;
    context.span.end(Math.max(at, context.lastActivityAt));
  }

  // --- contexts ---

  private contextForMessage(parentToolUseId: string | null, agentId: string | undefined, at: number): AgentContext | undefined {
    if (!parentToolUseId) return this.root;
    if (agentId && !this.agentIdToToolUseId.has(agentId)) {
      this.agentIdToToolUseId.set(agentId, parentToolUseId);
    }
    return this.subagentContext(parentToolUseId, at);
  }

  private contextForAgentId(agentId: string | undefined, at: number): AgentContext | undefined {
    if (!agentId) return this.root;
    const toolUseId = this.agentIdToToolUseId.get(agentId);
    return toolUseId ? this.subagentContext(toolUseId, at) : undefined;
  }

  private subagentContext(toolUseId: string, at: number): AgentContext | undefined {
    const existing = this.subagents.get(toolUseId);
    if (existing) return existing;
    const tool = this.tools.get(toolUseId);
    if (!tool) return undefined;

    const agentName = tool.subagentType ?? this.subagentTypes.get(toolUseId) ?? 'general-purpose';
    // The subagent span is a child of the Agent tool call that started it, even when the subagent runs in the
    // background. Agent calls run in the background by default: the tool call returns `async_launched` within
    // milliseconds, so this span outlives its parent. OpenTelemetry allows a child to end after its parent, and
    // the tool call is still what caused the subagent, so the span is not moved to the root.
    const span = startInactiveSpan({
      name: `invoke_agent ${agentName}`,
      op: OP_INVOKE_AGENT,
      parentSpan: tool.span,
      startTime: at,
      attributes: {
        [SENTRY_ORIGIN]: ORIGIN,
        [GEN_AI_OPERATION_NAME]: 'invoke_agent',
        [GEN_AI_PROVIDER_NAME]: this.options.providerName,
        [GEN_AI_AGENT_NAME]: agentName,
        ...this.conversationAttribute(),
      },
    });
    const context: AgentContext = { span, agentName, readyAt: at, lastActivityAt: at, ended: false };
    this.subagents.set(toolUseId, context);
    return context;
  }


  private setConversationId(id: string): void {
    if (this.conversationId === id) return;
    this.conversationId = id;
    this.rootSpan.setAttribute(GEN_AI_CONVERSATION_ID, id);
  }

  private conversationAttribute(): SpanAttributes {
    return this.conversationId ? { [GEN_AI_CONVERSATION_ID]: this.conversationId } : {};
  }
}

// --- helpers ---

interface ApiMessage {
  id?: unknown;
  model?: unknown;
  content?: unknown;
  stop_reason?: unknown;
  usage?: ApiUsage;
}

interface ApiUsage {
  input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/** Anthropic's `input_tokens` leaves cached tokens out; Sentry's includes them. */
function inputUsageAttributes(usage: ApiUsage): SpanAttributes {
  const uncached = usage.input_tokens ?? 0;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheCreation = usage.cache_creation_input_tokens ?? 0;
  return {
    [GEN_AI_USAGE_INPUT_TOKENS]: uncached + cacheRead + cacheCreation,
    [GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS]: cacheRead,
    [GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS]: cacheCreation,
  };
}

/**
 * Sums `modelUsage` over models. `inputTokens` leaves cached tokens out, as the API's `input_tokens` does. The SDK
 * type does not say so; a live run showed it (inputTokens 14 next to cacheReadInputTokens 18375, FINDINGS.md
 * 2026-12-11).
 */
function modelUsageAttributes(modelUsage: Record<string, ModelUsage> | undefined): SpanAttributes {
  if (!modelUsage) return {};
  let input = 0;
  let cacheRead = 0;
  let cacheCreation = 0;
  let output = 0;
  let reasoning: number | undefined;
  for (const usage of Object.values(modelUsage)) {
    input += usage.inputTokens ?? 0;
    cacheRead += usage.cacheReadInputTokens ?? 0;
    cacheCreation += usage.cacheCreationInputTokens ?? 0;
    output += usage.outputTokens ?? 0;
    if (typeof usage.thinkingTokens === 'number') reasoning = (reasoning ?? 0) + usage.thinkingTokens;
  }
  const totalInput = input + cacheRead + cacheCreation;
  const attributes: SpanAttributes = {
    [GEN_AI_USAGE_INPUT_TOKENS]: totalInput,
    [GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS]: cacheRead,
    [GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS]: cacheCreation,
    [GEN_AI_USAGE_OUTPUT_TOKENS]: output,
    [GEN_AI_USAGE_TOTAL_TOKENS]: totalInput + output,
  };
  if (reasoning !== undefined) attributes[GEN_AI_USAGE_REASONING_OUTPUT_TOKENS] = reasoning;
  return attributes;
}

/** Converts an Anthropic content block to a Sentry message part ({type, ...}). */
function toOutputPart(block: unknown): unknown {
  if (!isRecord(block)) return undefined;
  switch (block.type) {
    case 'text':
      return { type: 'text', content: block.text };
    case 'thinking':
      return { type: 'reasoning', content: block.thinking };
    case 'tool_use':
      return { type: 'tool_call', id: block.id, name: block.name, arguments: block.input };
    default:
      return undefined;
  }
}

function stringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function errorType(error: unknown): string {
  if (error instanceof Error) return error.name || error.constructor.name || 'Error';
  return typeof error;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
