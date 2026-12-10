import type { HookInput, Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

/**
 * A stand-in for the SDK's `query()` that replays a script. It does not start the Claude Code CLI and does not
 * call a model. It calls the hook callbacks it was given in `options.hooks`, in the script's order, the way the
 * CLI would call them in a real run. Whether a real run orders hooks and messages this way is not verified.
 */
export type Step =
  | { message: SDKMessage }
  | { hook: HookInput }
  | { advance: number }
  | { throw: Error };

export interface FakeQueryCalls {
  options?: Options;
  returned: boolean;
  interrupted: boolean;
}

export function fakeQuery(script: Step[], advanceClock: (ms: number) => void) {
  const calls: FakeQueryCalls = { returned: false, interrupted: false };

  const queryFn = (params: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }): Query => {
    calls.options = params.options;

    async function* run(): AsyncGenerator<SDKMessage, void> {
      try {
        for (const step of script) {
          if ('advance' in step) {
            advanceClock(step.advance);
          } else if ('hook' in step) {
            const matchers = params.options?.hooks?.[step.hook.hook_event_name] ?? [];
            const toolUseId = 'tool_use_id' in step.hook ? step.hook.tool_use_id : undefined;
            for (const matcher of matchers) {
              for (const hook of matcher.hooks) {
                await hook(step.hook, toolUseId, { signal: new AbortController().signal });
              }
            }
          } else if ('throw' in step) {
            throw step.throw;
          } else {
            yield step.message;
          }
        }
      } finally {
        calls.returned = true;
      }
    }

    const generator = run() as AsyncGenerator<SDKMessage, void> & Record<string, unknown>;
    generator.interrupt = async () => {
      calls.interrupted = true;
      return undefined;
    };
    return generator as unknown as Query;
  };

  return { queryFn, calls };
}
