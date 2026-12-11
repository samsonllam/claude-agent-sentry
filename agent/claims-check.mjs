// claims-check: an agent that audits this repository's README before a release.
//
// The repo's rule (CLAUDE.md): every number in the README was measured here and has a line in FINDINGS.md.
// The agent reads the README, looks for the finding behind each number, runs the tests, and reports each claim
// as backed, stale or unbacked. It exits with status 1 when a claim is stale or unbacked.
//
// It runs on the Claude Agent SDK and is traced with this package. With SENTRY_DSN set, the run goes to Sentry.
//
// Usage: node agent/claims-check.mjs [--record <file>]
//   SENTRY_DSN     send the trace to this Sentry project (optional)
//   CLAIMS_MODEL   model to use (default claude-haiku-5-5)
import * as Sentry from '@sentry/node';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { instrumentQuery } from '../dist/index.js';

const VERSION = 1;
const MODEL = process.env.CLAIMS_MODEL ?? 'claude-haiku-5-5';
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const recordTo = process.argv.includes('--record') ? process.argv[process.argv.indexOf('--record') + 1] : undefined;

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  tracesSampleRate: 1,
  release: `claims-check@${VERSION}`,
});
if (!process.env.SENTRY_DSN) console.error('SENTRY_DSN is not set: the run is traced but nothing is sent.');

const prompt = `You are auditing the documentation of this repository before a release.

The rule: every number in README.md must be backed by a line in FINDINGS.md, and must still be true.

1. Read README.md and list every measured claim that contains a number: test counts, token counts, costs, durations, version numbers of dependencies.
2. For each claim, find the line in FINDINGS.md that backs it.
3. Run the tests to confirm the test count.
4. Report every claim as "backed", "stale" (FINDINGS.md or the test run now says something different) or "unbacked" (no finding).`;

const schema = {
  type: 'object',
  required: ['claims'],
  properties: {
    claims: {
      type: 'array',
      items: {
        type: 'object',
        required: ['claim', 'status', 'evidence'],
        properties: {
          claim: { type: 'string', description: 'The claim as the README states it, shortened.' },
          status: { type: 'string', enum: ['backed', 'stale', 'unbacked'] },
          evidence: { type: 'string', description: 'The date of the FINDINGS.md line, or what was run, or why there is none.' },
        },
      },
    },
  },
};

// Optional recording of everything the SDK sends, for fixtures and for comparing runs.
const t0 = Date.now();
const record = [];
const log = (kind, data) => recordTo && record.push({ t: Date.now() - t0, kind, data });
const recordHook = event => [{ hooks: [async input => (log(`hook:${event}`, input), {})] }];

const tracedQuery = instrumentQuery(query, { agentName: 'claims-check' });

let result;
try {
  for await (const message of tracedQuery({
    prompt,
    options: {
      model: MODEL,
      cwd: repoRoot,
      settingSources: [],
      persistSession: false,
      tools: ['Read', 'Grep', 'Glob', 'Bash'],
      allowedTools: ['Read', 'Grep', 'Glob', 'Bash(npm test)'],
      permissionMode: 'dontAsk',
      outputFormat: { type: 'json_schema', schema },
      maxTurns: 40,
      maxBudgetUsd: 1,
      hooks: recordTo
        ? Object.fromEntries(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart', 'SubagentStop'].map(e => [e, recordHook(e)]))
        : {},
    },
  })) {
    log('message', message);
    if (message.type === 'assistant') {
      for (const block of message.message.content) {
        if (block.type === 'tool_use') console.error(`  ${block.name} ${JSON.stringify(block.input).slice(0, 100)}`);
      }
    }
    if (message.type === 'result') result = message;
  }
} finally {
  await Sentry.flush(10000);
  if (recordTo) writeFileSync(recordTo, JSON.stringify({ agentName: 'claims-check', version: VERSION, model: MODEL, sdkVersion: '0.3.341', record }, null, 1));
}

const claims = result?.structured_output?.claims ?? [];
for (const claim of claims) console.log(`${claim.status.padEnd(8)} ${claim.claim}\n         ${claim.evidence}`);
const usage = Object.values(result?.modelUsage ?? {}).reduce(
  (sum, u) => ({ input: sum.input + u.inputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens, output: sum.output + u.outputTokens }),
  { input: 0, output: 0 },
);
const bad = claims.filter(claim => claim.status !== 'backed').length;
console.log(
  `\nclaims-check v${VERSION} (${MODEL}): ${claims.length} claims, ${bad} not backed. ` +
    `${result?.subtype}, ${((Date.now() - t0) / 1000).toFixed(1)} s, ${usage.input} input + ${usage.output} output tokens, ` +
    `$${result?.total_cost_usd?.toFixed(4)} (SDK estimate), ${result?.permission_denials?.length ?? 0} permission denials.`,
);
process.exit(result?.subtype === 'success' && claims.length > 0 && bad === 0 ? 0 : 1);
