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
//   CLAIMS_EFFORT  reasoning effort, e.g. low (default: the model's own)
import * as Sentry from '@sentry/node';
import { createSdkMcpServer, query, tool } from '@anthropic-ai/claude-agent-sdk';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { instrumentQuery } from '../dist/index.js';

const VERSION = 2;
const MODEL = process.env.CLAIMS_MODEL ?? 'claude-haiku-5-5';
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const recordTo = process.argv.includes('--record') ? process.argv[process.argv.indexOf('--record') + 1] : undefined;

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  tracesSampleRate: 1,
  release: `claims-check@${VERSION}`,
});
if (!process.env.SENTRY_DSN) console.error('SENTRY_DSN is not set: the run is traced but nothing is sent.');

// Version 1 let the model run the tests through Bash. In all 3 traced runs it wrote a compound shell command that
// the permission rule refused, and one run then reported the test count as backed without having run anything
// (FINDINGS.md, 2026-12-12). So the measuring is now a tool of its own: nothing to compose, nothing to refuse.
const repoFacts = tool(
  'repo_facts',
  'Measures this repository now: runs the test suite, reads the installed dependency versions and the Node version, and runs the offline demo. Takes no input.',
  {},
  async () => {
    const lines = [];
    try {
      const reportFile = join(mkdtempSync(join(tmpdir(), 'claims-check-')), 'vitest.json');
      await promisify(execFile)('npx', ['vitest', 'run', '--reporter=json', `--outputFile=${reportFile}`], { cwd: repoRoot });
      const report = JSON.parse(readFileSync(reportFile, 'utf8'));
      lines.push(`Tests: ${report.numPassedTests} passed, ${report.numFailedTests} failed, ${report.numTotalTests} total, in ${report.testResults.length} files.`);
      for (const file of report.testResults) lines.push(`  ${file.name.replace(repoRoot, '')}: ${file.assertionResults.length} tests`);
    } catch (error) {
      lines.push(`The test run failed: ${String(error).slice(0, 300)}`);
    }
    const dependencies = JSON.parse(readFileSync(`${repoRoot}package.json`, 'utf8')).devDependencies;
    lines.push('Installed versions:');
    for (const name of Object.keys(dependencies)) {
      lines.push(`  ${name}: ${JSON.parse(readFileSync(`${repoRoot}node_modules/${name}/package.json`, 'utf8')).version}`);
    }
    lines.push(`Node: ${process.version}`);
    try {
      const { stdout } = await promisify(execFile)('node', ['examples/replay.mjs'], { cwd: repoRoot });
      lines.push('Output of the offline demo (node examples/replay.mjs):', stdout);
    } catch (error) {
      lines.push(`The demo failed: ${String(error).slice(0, 300)}`);
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  },
);

const prompt = `You are auditing the documentation of this repository before a release.

The rule: every number in README.md must be backed by a line in FINDINGS.md, and must still be true.

1. Read README.md and FINDINGS.md, and call the repo_facts tool. Do all three in your first turn.
2. List every measured claim in README.md that contains a number: test counts, token counts, costs, durations, version numbers of dependencies.
3. Give each claim one status:
   - "backed": a FINDINGS.md line or repo_facts supports it.
   - "stale": a later FINDINGS.md line or repo_facts now says something different.
   - "unbacked": nothing supports it.
   - "unverified": you could not run the check that would decide it. Never report such a claim as backed.
Keep each evidence note under 15 words: the date of the FINDINGS.md line, or the repo_facts value.`;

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
          status: { type: 'string', enum: ['backed', 'stale', 'unbacked', 'unverified'] },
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

// The recorder sits under the tracing wrapper, so it sees what the SDK really sends (stream events included).
const recordingQuery = params => {
  const run = query(params);
  if (!recordTo) return run;
  return (async function* () {
    for await (const message of run) {
      log('message', message);
      yield message;
    }
  })();
};
const tracedQuery = instrumentQuery(recordingQuery, { agentName: 'claims-check' });

let result;
try {
  for await (const message of tracedQuery({
    prompt,
    options: {
      model: MODEL,
      cwd: repoRoot,
      settingSources: [],
      persistSession: false,
      // Skips the CLI's hidden request that writes a session title (1446 input tokens per run in version 1).
      title: 'claims-check',
      // Optional. `low` made 3 traced runs shorter (15 to 28 s against 22 to 30 s) but they caught fewer stale claims.
      ...(process.env.CLAIMS_EFFORT ? { effort: process.env.CLAIMS_EFFORT } : {}),
      tools: ['Read', 'Grep', 'Glob'],
      mcpServers: { checks: createSdkMcpServer({ name: 'checks', tools: [repoFacts] }) },
      allowedTools: ['Read', 'Grep', 'Glob', 'mcp__checks__repo_facts'],
      permissionMode: 'dontAsk',
      outputFormat: { type: 'json_schema', schema },
      maxTurns: 40,
      maxBudgetUsd: 1,
      hooks: recordTo
        ? Object.fromEntries(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart', 'SubagentStop'].map(e => [e, recordHook(e)]))
        : {},
    },
  })) {
    if (message.type === 'assistant') {
      for (const block of message.message.content) {
        if (block.type === 'tool_use') console.error(`  ${block.name} ${JSON.stringify(block.input).slice(0, 100).replaceAll(repoRoot, '')}`);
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
