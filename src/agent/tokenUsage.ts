import type { ResponseUsage } from 'openai/resources/responses/responses';

export function tokenUsage(usage: ResponseUsage | undefined) {
  return {
    inputTokens: usage?.input_tokens,
    cachedTokens: usage?.input_tokens_details?.cached_tokens,
    cacheWriteTokens: usage?.input_tokens_details?.cache_write_tokens,
    outputTokens: usage?.output_tokens,
    reasoningTokens: usage?.output_tokens_details?.reasoning_tokens,
    totalTokens: usage?.total_tokens,
  };
}
