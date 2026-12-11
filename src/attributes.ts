// Span ops and attribute keys from Sentry's conventions:
// https://conventions.sentry.dev/ops/#gen_ai
// https://conventions.sentry.dev/attributes/gen_ai/
// https://docs.sentry.io/platforms/javascript/guides/node/agent-tracing/manual-instrumentation/

export const OP_INVOKE_AGENT = 'gen_ai.invoke_agent';
export const OP_CHAT = 'gen_ai.chat';
export const OP_EXECUTE_TOOL = 'gen_ai.execute_tool';

export const ORIGIN = 'auto.ai.claude_agent_sdk';

export const SENTRY_ORIGIN = 'sentry.origin';
export const ERROR_TYPE = 'error.type';

export const GEN_AI_OPERATION_NAME = 'gen_ai.operation.name';
export const GEN_AI_PROVIDER_NAME = 'gen_ai.provider.name';
export const GEN_AI_AGENT_NAME = 'gen_ai.agent.name';
export const GEN_AI_CONVERSATION_ID = 'gen_ai.conversation.id';

export const GEN_AI_REQUEST_MODEL = 'gen_ai.request.model';
export const GEN_AI_RESPONSE_MODEL = 'gen_ai.response.model';
export const GEN_AI_RESPONSE_ID = 'gen_ai.response.id';
export const GEN_AI_RESPONSE_FINISH_REASONS = 'gen_ai.response.finish_reasons';
export const GEN_AI_RESPONSE_STREAMING = 'gen_ai.response.streaming';
// Seconds from the start of the request to the first chunk of the response.
export const GEN_AI_RESPONSE_TIME_TO_FIRST_CHUNK = 'gen_ai.response.time_to_first_chunk';

export const GEN_AI_INPUT_MESSAGES = 'gen_ai.input.messages';
export const GEN_AI_OUTPUT_MESSAGES = 'gen_ai.output.messages';

export const GEN_AI_TOOL_NAME = 'gen_ai.tool.name';
// Not in the conventions registry page as read on 2026-12-11, but Sentry's own Anthropic integration sets it
// (packages/server-utils/src/ai/core/gen-ai-attributes.ts in getsentry/sentry-javascript).
export const GEN_AI_TOOL_CALL_ID = 'gen_ai.tool.call.id';
export const GEN_AI_TOOL_CALL_ARGUMENTS = 'gen_ai.tool.call.arguments';
export const GEN_AI_TOOL_CALL_RESULT = 'gen_ai.tool.call.result';

// Token counts. input_tokens is the total and includes cached tokens; the cache counts are subsets of it.
export const GEN_AI_USAGE_INPUT_TOKENS = 'gen_ai.usage.input_tokens';
export const GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS = 'gen_ai.usage.cache_read.input_tokens';
export const GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS = 'gen_ai.usage.cache_creation.input_tokens';
export const GEN_AI_USAGE_OUTPUT_TOKENS = 'gen_ai.usage.output_tokens';
export const GEN_AI_USAGE_REASONING_OUTPUT_TOKENS = 'gen_ai.usage.reasoning.output_tokens';
export const GEN_AI_USAGE_TOTAL_TOKENS = 'gen_ai.usage.total_tokens';

export const GEN_AI_COST_TOTAL_TOKENS = 'gen_ai.cost.total_tokens';
