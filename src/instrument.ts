import type { HookCallbackMatcher, HookEvent, Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeAgentTracer } from './tracer.js';
import type { ClaudeAgentTracerOptions } from './tracer.js';

export interface InstrumentOptions extends Omit<ClaudeAgentTracerOptions, 'now'> {
  /**
   * Get real output token counts for `chat` spans. Default `true`.
   *
   * The SDK only reports a response's real output tokens in its `message_delta` stream event, and only sends stream
   * events when `includePartialMessages` is on. So when this is `true` and you have not set `includePartialMessages`
   * yourself, the wrapper turns it on and keeps the extra `stream_event` messages out of your loop: you see the
   * same messages as without the wrapper. Set it to `false` to leave `includePartialMessages` alone.
   */
  streamUsage?: boolean;
}

type QueryParams = { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options };
type QueryFunction = (params: QueryParams) => Query;

/**
 * Wraps the SDK's `query()` so that every run is traced.
 *
 * ```ts
 * import { query } from '@anthropic-ai/claude-agent-sdk';
 * import { instrumentQuery } from 'claude-agent-sentry';
 *
 * const tracedQuery = instrumentQuery(query, { agentName: 'my-agent' });
 * for await (const message of tracedQuery({ prompt: 'Hello' })) { ... }
 * ```
 *
 * The wrapper adds observe-only hooks (PreToolUse, PostToolUse, PostToolUseFailure, SubagentStop) after any hooks
 * you pass, and reads the message stream as you consume it. Unless you set `includePartialMessages` or pass
 * `streamUsage: false`, it also turns `includePartialMessages` on and hides the stream events from you (see
 * `InstrumentOptions.streamUsage`). It does not change any other option. The spans end when the stream ends,
 * throws, or you stop iterating.
 */
export function instrumentQuery<F extends QueryFunction>(queryFn: F, instrumentOptions: InstrumentOptions = {}): F {
  const { streamUsage = true, ...tracerOptions } = instrumentOptions;
  const traced = (params: QueryParams): Query => {
    const tracer = new ClaudeAgentTracer(tracerOptions, params.prompt);
    // Only when the caller left `includePartialMessages` unset: an explicit `false` is the caller's choice.
    const addPartialMessages = streamUsage && params.options?.includePartialMessages === undefined;
    let query: Query;
    try {
      query = queryFn({
        ...params,
        options: {
          ...params.options,
          ...(addPartialMessages ? { includePartialMessages: true } : {}),
          hooks: mergeHooks(params.options?.hooks, tracer.hooks()),
        },
      });
    } catch (error) {
      tracer.finish(error);
      throw error;
    }
    return wrapQuery(query, tracer, addPartialMessages);
  };
  return traced as F;
}

export function mergeHooks(
  userHooks: Options['hooks'],
  tracerHooks: Partial<Record<HookEvent, HookCallbackMatcher[]>>,
): Options['hooks'] {
  const merged: Partial<Record<HookEvent, HookCallbackMatcher[]>> = { ...userHooks };
  for (const [event, matchers] of Object.entries(tracerHooks) as Array<[HookEvent, HookCallbackMatcher[]]>) {
    merged[event] = [...(merged[event] ?? []), ...matchers];
  }
  return merged;
}

/**
 * Returns an object that behaves like the SDK's Query: iterating it feeds the tracer, and every other member
 * (interrupt(), setPermissionMode(), ...) goes to the original query.
 */
function wrapQuery(query: Query, tracer: ClaudeAgentTracer, hideStreamEvents: boolean): Query {
  let done = false;

  async function* iterate(): AsyncGenerator<SDKMessage, void> {
    let error: unknown;
    try {
      for (;;) {
        const next = await query.next();
        if (next.done) {
          done = true;
          return;
        }
        try {
          tracer.handleMessage(next.value);
        } catch {
          // Tracing must never break the agent run.
        }
        // Stream events the caller did not ask for (see `streamUsage`) stay inside the wrapper.
        if (hideStreamEvents && next.value.type === 'stream_event') continue;
        yield next.value;
      }
    } catch (caught) {
      error = caught;
      throw caught;
    } finally {
      try {
        // The consumer stopped early (break or return): close the SDK's iterator too.
        if (!done && error === undefined) await query.return(undefined);
      } finally {
        tracer.finish(error);
      }
    }
  }

  const generator = iterate();
  return new Proxy(generator, {
    get(target, property) {
      if (property === 'next' || property === 'return' || property === 'throw' || property === Symbol.asyncIterator) {
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      }
      const value = Reflect.get(query, property, query) as unknown;
      return typeof value === 'function' ? value.bind(query) : value;
    },
    has(target, property) {
      return Reflect.has(target, property) || Reflect.has(query, property);
    },
  }) as unknown as Query;
}
