# Findings

A log of what was learned while building this package. Facts about this work only. The repo is public.

- Format: `- YYYY-MM-DD | what was found | how it was seen (command, file and symbol, or doc URL)`
- One finding per line, appended at the bottom. No line breaks inside a finding.
- Never reword or delete an old line. A correction is a new line that names the date of the line it corrects.
- Belongs: a measured number, an attempt that failed and why, Agent SDK or Sentry behaviour that differs from the docs or from what was expected, a decision and its reason.
- Does not belong: routine progress such as "added tests".

- 2026-12-11 | With Sentry `traceLifecycle: 'static'`, `gen_ai.*` child spans are moved out of the transaction and sent as v2 span items in the same envelope; one test expectation assumed they stay in the transaction and was fixed (fix reported by the version 0 session, not re-checked) | `extractGenAiSpansFromEvent` declared in `@sentry/core` 11.26.0 `build/types/tracing/spans/extractGenAiSpans.d.ts`; pinned by `test/static-lifecycle.test.ts`
- 2026-12-11 | `output_tokens` on each assistant message is a placeholder per the SDK cost-tracking docs, so `chat` spans carry no output tokens by default; the root span gets run totals from `modelUsage`, and `includePartialMessages: true` gives per-chat output tokens from `message_delta` stream events | `src/tracer.ts` comment near line 330 (docs claim not re-checked against the live docs), `message_delta` handling near line 381, `modelUsageAttributes` near line 626
- 2026-12-11 | Mutation check as reported by the version 0 session (not redone here): breaking the token math made 3 tests fail, breaking subagent nesting made 1 test fail | version 0 session report in chat, not re-checked
- 2026-12-11 | `npm audit` flagged moderate and critical findings with vitest 4.x (as reported by the version 0 session, not re-checked); with vitest 5.1.2 installed it now reports 0 vulnerabilities | `npm audit` printed `found 0 vulnerabilities`; `node_modules/vitest/package.json` version 5.1.2; the vitest 4.x result is not re-checked
- 2026-12-11 | A tool span still open when the run ends is closed with status `cancelled`, and `@sentry/core` 11.26.0 turns `cancelled` into `ok` when it converts to streamed spans, so it does not count as a tool error | `src/tracer.ts` near line 260; `status === "cancelled" ? "ok"` in `node_modules/@sentry/core/build/esm/tracing/spans/spanJsonToStreamedSpan.js:14`; asserted in `test/instrument.test.ts` near lines 419-422
- 2026-12-11 | All 16 tests use hand-written fixtures and a fake `query`; no live model run has happened, so none of them shows that a real Agent SDK run produces these spans | `npm test` printed `Tests  16 passed (16)` across 2 files; fixture header in `test/fixtures/hand-written.ts`
