# claude-agent-sentry

[![CI](https://github.com/samsonllam/claude-agent-sentry/actions/workflows/ci.yml/badge.svg)](https://github.com/samsonllam/claude-agent-sentry/actions/workflows/ci.yml)

Sentry Agent Tracing for [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/) runs: every model call, tool call and subagent of a `query()` becomes a span in Sentry, with tokens and cost.

> **Community package.** It is not affiliated with, endorsed by or supported by Sentry or Anthropic.
> **Not on npm yet.** See [Status](#status) for what has been tested.

Sentry has no instrumentation for `@anthropic-ai/claude-agent-sdk` in JavaScript. The request for one, [getsentry/sentry-javascript#19273](https://github.com/getsentry/sentry-javascript/issues/19273), is open, and an earlier attempt inside the Sentry SDK ([#17844](https://github.com/getsentry/sentry-javascript/pull/17844)) was closed without being merged; its author reported timing problems when hooking `query` automatically. This package takes the other road. It patches nothing. It uses what the Agent SDK already gives you: the message stream and hooks.

## Quick start

```sh
npm install github:samsonllam/claude-agent-sentry
```

Change one import in your agent:

```ts
import * as Sentry from '@sentry/node';
import { query } from 'claude-agent-sentry/query'; // was: '@anthropic-ai/claude-agent-sdk'

Sentry.init({ dsn: process.env.SENTRY_DSN, tracesSampleRate: 1 });

for await (const message of query({ prompt: 'Summarize this repo', options: { allowedTools: ['Read', 'Glob'] } })) {
  // use the messages as before
}
```

`query` takes the same arguments and returns the same `Query` object as the SDK's. To name the agent or record content, wrap the SDK's function yourself:

```ts
import { query } from '@anthropic-ai/claude-agent-sdk';
import { instrumentQuery } from 'claude-agent-sentry';

const tracedQuery = instrumentQuery(query, { agentName: 'repo-helper', recordInputs: true, recordOutputs: true });
```

To see it work without a model or a Sentry account, run the offline demo. It replays a recorded live run through the tracer and prints the spans Sentry would receive:

```sh
npm install && npm run demo
```

```
 start  length  span                               tokens
 0.00s 11.13s  invoke_agent live-check            28.4K in + 806 out
 3.73s  2.20s    chat claude-haiku-5-5            5.0K in + 344 out
 5.67s  0.02s    execute_tool Read
 5.93s  0.02s    execute_tool Read                  error: tool_error
 5.95s  1.67s    chat claude-haiku-5-5            5.5K in + 207 out
 7.62s  0.01s    execute_tool Agent
 7.63s  2.35s      invoke_agent file-counter
 7.63s  1.38s        chat claude-haiku-5-5        1.7K in
 9.01s  0.03s        execute_tool Glob
 9.05s  0.93s        chat claude-haiku-5-5        1.8K in
 7.64s  1.41s    chat claude-haiku-5-5            6.2K in + 92 out
10.00s  1.12s    chat claude-haiku-5-5            6.8K in + 9 out
```

## What the wrapper does to your run

- It appends observe-only hooks (`PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `SubagentStop`) after any hooks you pass. They return `{}` and never block a tool.
- Unless you set `includePartialMessages` yourself, it turns it on and keeps the extra `stream_event` messages out of your loop. The SDK reports a response's real output tokens only in those events; the `output_tokens` on an assistant message is a placeholder. Pass `streamUsage: false` to switch this off.
- No other option is touched. An error inside the tracer is swallowed and never breaks the run.

Spans end when the stream ends, when it throws, or when you stop iterating. If you never iterate, nothing ends.

### Options

| Option | Default | Meaning |
| - | - | - |
| `agentName` | `'claude-agent'` | Name in `invoke_agent {agentName}` and `gen_ai.agent.name`. |
| `recordInputs` | `false` | Record the prompt and tool arguments. |
| `recordOutputs` | `false` | Record model output, tool results and the final result. |
| `streamUsage` | `true` | Turn on `includePartialMessages` to get output tokens per `chat` span (see above). |
| `providerName` | `'anthropic'` | `gen_ai.provider.name`. Set it if the SDK runs on another provider. |
| `parentSpan` | active span | Parent of the `invoke_agent` span. `null` starts a new trace. |

Prompt, message and tool content is **off by default**, because it can hold personal data, secrets or file contents. With it off, Sentry titles the conversation "Untitled conversation".

For lower-level control, `ClaudeAgentTracer` takes the same options. Call `handleMessage()` for every message, pass `hooks()` into the query options, and call `finish()` at the end.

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

| Span | Source in the SDK | Timing |
| - | - | - |
| `invoke_agent` (root) | the `query()` call | from the call to the end of the stream |
| `chat` | `assistant` messages, grouped by `message.id` | from the `requesting` status (or the last tool result) to the last message of that response |
| `execute_tool` | `tool_use` blocks and the tool hooks | from `PreToolUse` or the `tool_use` block, whichever comes first, to `PostToolUse` / `PostToolUseFailure`, the `tool_result` block or a permission denial |
| `invoke_agent` (subagent) | `task_started`, and messages with `parent_tool_use_id` | from the first sign of the subagent to `SubagentStop` or `task_notification` |

Three things a live run does that are easy to get wrong:

- **Tools start before the response ends.** The SDK runs a tool while the response that asked for it is still streaming. A `chat` span therefore overlaps the first tool spans it caused, and stays one span per response.
- **Agent calls run in the background by default.** The `execute_tool Agent` span covers only the launch (the call returns `async_launched` within milliseconds). The subagent's `invoke_agent` span is its child and ends after it. Sentry's Agents view draws this nesting without problems.
- **One `query()` can yield two `result` messages.** After a background subagent finishes, the main agent takes another turn. The root span takes the totals of the last result.

### Attributes

All spans: `sentry.origin` = `auto.ai.claude_agent_sdk`, `gen_ai.operation.name`, `gen_ai.agent.name`, and `gen_ai.conversation.id` = the SDK's `session_id`, so each run is one conversation in Sentry.

- **Root `invoke_agent`**: token totals from the result message's `modelUsage`, summed over models. That covers subagents; the result's `usage` field does not. `gen_ai.cost.total_tokens` is the SDK's `total_cost_usd`, which the SDK docs call a client-side estimate, not billing data. An error result sets error status and `error.type` to the result subtype.
- **`chat`**: `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.response.id`, token counts, `gen_ai.response.finish_reasons`, and with stream events `gen_ai.response.streaming` and `gen_ai.response.time_to_first_chunk`. `gen_ai.usage.input_tokens` includes cache reads and cache writes, and the two cache counts are reported as subsets of it, as Sentry requires. An assistant message with an `error` sets error status and `error.type`.
- **`execute_tool`**: `gen_ai.tool.name` and `gen_ai.tool.call.id`. A failed tool gets error status and `error.type`: `tool_error` when the tool ran and failed, `permission_denied` when the permission rules refused the call, `interrupted` when the hook says it was interrupted.

Subagent `invoke_agent` spans carry no token counts, so Sentry does not count the same tokens twice.

## What the traces found

The package was debugged with its own traces. Each line here has its evidence in [FINDINGS.md](FINDINGS.md). The write-up with the Sentry screenshots is [on DEV](https://dev.to/samsonllam/sentry-had-no-tracing-for-the-claude-agent-sdk-i-built-it-and-the-traces-caught-my-agent-passing-3kj3).

- **A hidden model call in every run.** The run total on the root span was higher than the sum of the `chat` spans, by the same 1368 input tokens in three runs. The cause: the Claude Code CLI makes a request of its own to write a session title. It is billed in the run total but never appears in the message stream. Passing `title` in the `query()` options skips it. On a two-request run that took the SDK's cost estimate from $0.00067 to $0.00046.
- **A double-counted response.** The first live trace showed two `chat` spans with the same response id, each carrying the response's 5012 input tokens. The tracer ended the span at the first tool result while the response was still streaming. Fixed, and pinned by a recorded fixture.
- **A startup delay billed to the model.** The first `chat` span of the first recorded run lasted 5.93 s, of which 3.735 s was the CLI starting. Chat spans now start when the request goes out.

### The agent in this repo

`agent/claims-check.mjs` is a small agent on the Agent SDK that audits this README before a release: every number in it must have a line in FINDINGS.md and must still be true. It exits with status 1 when a claim is stale or unbacked. It is traced with this package, and its traces changed it:

| | Version 1 (3 runs) | Version 2 (3 runs) |
| - | - | - |
| Refused tool calls per run | 1 | 0 |
| Model responses per run | 4 to 5 | 2 |
| Input tokens per run | 58693 to 89752 | 19412 to 19419 |
| Duration | 30.1 to 40.7 s | 22.4 to 30.1 s |
| Cost per run (SDK estimate) | $0.0068 to $0.0079 | $0.0043 to $0.0056 |

On the same README, one run of each: version 1 took 124924 input tokens and $0.0133, version 2 took 25177 and $0.0079.

In version 1 the model ran the tests through Bash and wrote compound shell commands that the permission rule refused, in every run. One run then reported the README's test count as backed without having run anything, and the run was green. The trace shows it as an `execute_tool Bash` span of about 10 ms with error status. Version 2 replaces Bash with one tool that measures the repo, adds an `unverified` status, and sets a session title. What is left is one long `chat` span: thinking is 71% to 84% of the output tokens. Lowering the effort made the runs shorter but they caught fewer stale claims, so the default stays.

```sh
SENTRY_DSN=... node agent/claims-check.mjs
```

## Status

What was run in this repo:

- 29 Vitest tests. 23 feed **hand-written** message and hook sequences through a fake `query()`. 6 replay **two recorded live runs** (`test/fixtures/recorded/`): a toy run with two Reads, one of which fails, and a background subagent; and a claims-check run with a refused Bash call. All of them check the spans that Sentry's client hands to an in-memory transport. No test calls a model or the network.
- Live runs on claude-haiku-5-5 with `@sentry/node` 11.26.0 and `@anthropic-ai/claude-agent-sdk` 0.3.341, sent to a real Sentry project. Sentry's Agents view showed a run as one conversation with 6 LLM calls, 1 error (the failed Read) and the background subagent nested under its Agent call.

Not verified yet:

- Models other than claude-haiku-5-5, runs longer than about a minute, foreground subagents, MCP servers outside the process.
- Streaming input mode (several turns per `query()`), session resume, and the SDK's own OpenTelemetry export running at the same time.
- Node versions other than 22, and `@sentry/core` versions other than 11.26.0.

## Known limits

- **Subagent output tokens.** The SDK sends no stream events for subagent responses, so subagent `chat` spans have input tokens but no output tokens. The root span has the run's output total.
- **Subagent text responses.** The SDK docs say a subagent response with only text is not forwarded unless you set `forwardSubagentText: true`. In the recorded runs it was forwarded when `includePartialMessages` was on, and not when it was off.
- **Requests the stream does not show.** The CLI's session-title request (see above) has no `chat` span. Its tokens are only in the root span's totals.
- **No request content on `chat` spans.** The SDK stream does not carry the full request sent to the model, so `gen_ai.input.messages` is only set on the root span (the prompt, when it is a string).
- **Empty reasoning parts.** claude-haiku-5-5 thinking blocks arrive with empty text, so with `recordOutputs` on, reasoning parts are empty.
- **Tools cut off by the end of a run** end with status `cancelled`. Sentry reports `cancelled` streamed spans as `ok`.
- ESM only, like the SDK.

## Development

```sh
npm install
npm test
npm run typecheck
npm run build
npm run demo
```

## Credits

- Sentry's contributor skill [`add-ai-integration`](https://github.com/getsentry/sentry-javascript/blob/develop/.agents/skills/add-ai-integration/SKILL.md) in getsentry/sentry-javascript. This package follows its advice to use Sentry's gen_ai conventions and to prefer native interfaces (here, the SDK's hooks and message stream) over patching.
- Sentry's [gen_ai attribute conventions](https://conventions.sentry.dev/attributes/gen_ai/), [span ops](https://conventions.sentry.dev/ops/#gen_ai) and [manual instrumentation guide](https://docs.sentry.io/platforms/javascript/guides/node/agent-tracing/manual-instrumentation/).
- Sentry's Anthropic integration in getsentry/sentry-javascript (`packages/server-utils/src/ai/anthropic-ai/`), for how it adds cache tokens into the input total and how it names tool spans.
- [getsentry/sentry-javascript#17844](https://github.com/getsentry/sentry-javascript/pull/17844) by codyde, an earlier attempt at this instrumentation inside the Sentry SDK. This package shares no code with it. It is listed because it shows the need, and what made the automatic route hard.
- The Claude Agent SDK docs on [cost tracking](https://code.claude.com/docs/en/agent-sdk/cost-tracking) and [subagents](https://code.claude.com/docs/en/agent-sdk/subagents), for how usage and subagent messages appear in the stream.

## License

MIT
