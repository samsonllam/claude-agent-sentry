# claude-agent-sentry

Sentry Agent Tracing spans for [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/) runs.

> **Community package.** It is not affiliated with, endorsed by or supported by Sentry or Anthropic.
> **Version 0, not on npm yet.** It has been tested against hand-written message sequences and one recorded live run. See [Status](#status).

It wraps the SDK's `query()` and turns each run into the span tree that Sentry's [Agent Tracing](https://docs.sentry.io/platforms/javascript/guides/node/agent-tracing/manual-instrumentation/) expects. It is a standalone answer to [getsentry/sentry-javascript#19273](https://github.com/getsentry/sentry-javascript/issues/19273), "Add instrumentation for `@anthropic-ai/claude-agent-sdk`".

## Usage

```ts
import * as Sentry from '@sentry/node';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { instrumentQuery } from 'claude-agent-sentry';

Sentry.init({ dsn: process.env.SENTRY_DSN, tracesSampleRate: 1 });

const tracedQuery = instrumentQuery(query, { agentName: 'repo-helper' });

for await (const message of tracedQuery({ prompt: 'Summarize this repo', options: { allowedTools: ['Read', 'Glob'] } })) {
  // use the messages as before
}
```

`tracedQuery` takes the same arguments and returns the same `Query` object as `query()`. Methods such as `interrupt()` go straight to the SDK.

What the wrapper changes: it appends observe-only hooks (`PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `SubagentStop`) after any hooks you pass. They return `{}` and never block a tool. No other option is touched.

Spans end when the stream ends, when it throws, or when you stop iterating. If you never iterate, nothing ends.

### Options

| Option | Default | Meaning |
| - | - | - |
| `agentName` | `'claude-agent'` | Name in `invoke_agent {agentName}` and `gen_ai.agent.name`. |
| `recordInputs` | `false` | Record the prompt and tool arguments. |
| `recordOutputs` | `false` | Record model output, tool results and the final result. |
| `providerName` | `'anthropic'` | `gen_ai.provider.name`. Set it if the SDK runs on another provider. |
| `parentSpan` | active span | Parent of the `invoke_agent` span. `null` starts a new trace. |

Prompt, message and tool content is **off by default**, because it can hold personal data, secrets or file contents.

If you need lower-level control, `ClaudeAgentTracer` takes the same options. Call `handleMessage()` for every message, pass `hooks()` into the query options, and call `finish()` at the end.

## Span tree

```
invoke_agent {agentName}           gen_ai.invoke_agent
├─ chat {model}                    gen_ai.chat          one per model response (one message.id)
├─ execute_tool Read               gen_ai.execute_tool  one per tool call
├─ execute_tool Agent              gen_ai.execute_tool  a subagent call
│  └─ invoke_agent {subagent_type} gen_ai.invoke_agent
│     ├─ chat {model}
│     └─ execute_tool Grep
└─ chat {model}
```

Agent calls run in the background by default. The `execute_tool Agent` span then covers only the launch (the call returns `async_launched` within milliseconds), and the subagent's `invoke_agent` span, its child, ends after it.

| Span | Source in the SDK | Timing |
| - | - | - |
| `invoke_agent` (root) | the `query()` call | from the call to the end of the stream |
| `chat` | `assistant` messages, grouped by `message.id` | from when the agent was ready (start, last tool result, or previous response) to the last message of that response |
| `execute_tool` | `tool_use` blocks and the tool hooks | from `PreToolUse` or the `tool_use` block, whichever comes first, to `PostToolUse` / `PostToolUseFailure` or the `tool_result` block |
| `invoke_agent` (subagent) | `task_started`, and messages with `parent_tool_use_id` | from the first sign of the subagent to `SubagentStop` or `task_notification` |

### Attributes

All spans: `sentry.origin` = `auto.ai.claude_agent_sdk`, `gen_ai.operation.name`, `gen_ai.agent.name`, and `gen_ai.conversation.id` = the SDK's `session_id`.

- **Root `invoke_agent`**: token totals from the result message's `modelUsage`, summed over models. That covers subagents; the result's `usage` field does not. `gen_ai.cost.total_tokens` is the SDK's `total_cost_usd`, which the SDK docs call a client-side estimate, not billing data. An error result sets error status and `error.type` to the result subtype.
- **`chat`**: `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.response.id`, and input token counts. `gen_ai.usage.input_tokens` includes cache reads and cache writes, and the two cache counts are reported as subsets of it, as Sentry requires. An assistant message with an `error` sets error status and `error.type`.
- **`execute_tool`**: `gen_ai.tool.name` and `gen_ai.tool.call.id`. A failed tool gets error status and `error.type` = `tool_error` (`interrupted` if the hook says it was interrupted).

Subagent `invoke_agent` spans carry no token counts, so Sentry does not count the same tokens twice.

## Status

What exists and was run in this repo: the mapping, and 20 Vitest tests. 16 feed **hand-written** message and hook sequences through a fake `query()`. 4 replay **one recorded live run** (`test/fixtures/recorded/`, claude-haiku-5-5, two Reads of which one fails, one background subagent, `includePartialMessages: true`). All of them check the spans that Sentry's client hands to an in-memory transport. The tests use `@sentry/node` 11.26.0 and `@anthropic-ai/claude-agent-sdk` 0.3.341. No test calls a model or the network.

The live run also showed that `modelUsage.inputTokens` leaves cached tokens out, as the API's `input_tokens` does (14 next to 18375 cache reads).

A second live run with the same script was sent to a real Sentry project. Sentry's Agents view showed it as one conversation with 6 LLM calls, 1 error (the failed Read) and the background subagent nested under its Agent call.

Not verified yet:

- How Sentry's Agents view looks with `recordInputs` / `recordOutputs` on. With them off, the conversation is titled "Untitled conversation".
- Any live run other than these two: other models, longer runs, foreground subagents.

## Known limits

- **Output tokens per `chat` span.** The SDK docs say an assistant message's `output_tokens` is a placeholder. So `chat` spans carry no output count, unless you set `includePartialMessages: true`; then the count comes from the `message_delta` stream event. In the recorded run, subagent responses had no stream events, so subagent `chat` spans have no output count even then. The root span always has the run's output total.
- **Token totals.** In the recorded run, the root span's totals (from `modelUsage`) were 1368 input tokens higher than the sum of the `chat` spans. Which request they belong to is not known.
- **Subagent responses.** The SDK docs say that by default only subagent messages with tool calls are forwarded, so a text-only subagent response would have no `chat` span unless you set `forwardSubagentText: true`. In the recorded run, the background subagent's final text response was forwarded without it.
- **No request content on `chat` spans.** The SDK stream does not carry the full request sent to the model, so `gen_ai.input.messages` is only set on the root span (the prompt, when it is a string).
- **Tools cut off by the end of a run** end with status `cancelled`. Sentry reports `cancelled` streamed spans as `ok`.
- **Not tested:** streaming input mode (several turns per `query()`), session resume, the SDK's own OpenTelemetry export running at the same time, and Node versions other than the one used here.
- ESM only, like the SDK.

## Development

```sh
npm install
npm test
npm run typecheck
npm run build
```

## Credits

- Sentry's contributor skill [`add-ai-integration`](https://github.com/getsentry/sentry-javascript/blob/develop/.agents/skills/add-ai-integration/SKILL.md) in getsentry/sentry-javascript. This package follows its advice to use Sentry's gen_ai conventions and to prefer native interfaces (here, the SDK's hooks and message stream) over patching.
- Sentry's [gen_ai attribute conventions](https://conventions.sentry.dev/attributes/gen_ai/), [span ops](https://conventions.sentry.dev/ops/#gen_ai) and [manual instrumentation guide](https://docs.sentry.io/platforms/javascript/guides/node/agent-tracing/manual-instrumentation/).
- Sentry's Anthropic integration in getsentry/sentry-javascript (`packages/server-utils/src/ai/anthropic-ai/`), for how it adds cache tokens into the input total and how it names tool spans.
- The Claude Agent SDK docs on [cost tracking](https://code.claude.com/docs/en/agent-sdk/cost-tracking) and [subagents](https://code.claude.com/docs/en/agent-sdk/subagents), for how usage and subagent messages appear in the stream.

## License

MIT
