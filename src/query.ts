import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { instrumentQuery } from './instrument.js';

/**
 * Drop-in replacement for the SDK's `query()`: same arguments, same return value, traced with the default options.
 *
 * ```ts
 * import { query } from 'claude-agent-sentry/query';
 * ```
 *
 * It is the one change to make in an existing agent. Use `instrumentQuery()` instead when you want to set
 * `agentName`, `recordInputs` or the other options.
 */
export const query: typeof sdkQuery = instrumentQuery(sdkQuery);
