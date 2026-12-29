import { APIError } from 'openai';
import type { Response, ResponseCreateParamsNonStreaming } from 'openai/resources/responses/responses';
import { z } from 'zod';
import type { ResponsesClient } from './AgentRuntime.js';

const MAX_THREADS = 512;
const MAX_AGE_MS = 30 * 60_000;

type Baseline = { responseId: string; sourceMessageId: number; savedAt: number };

// Only known codes and counts may enter the log, even if the API adds more fields.
const diagnosticSchema = z.object({
  type: z.enum(['cache_hit', 'cache_miss', 'comparison_response_not_found', 'unavailable']),
  reason: z.enum([
    'model_changed', 'prompt_cache_key_changed', 'service_tier_changed', 'tools_changed',
    'text_format_changed', 'reasoning_effort_changed', 'verbosity_changed', 'context_compacted', 'input_changed',
  ]).optional().catch(undefined),
  comparison_reusable_tokens: z.int().nonnegative().nullish(),
  cache_missed_tokens: z.int().nonnegative().nullish(),
});

function comparisonMetrics(response: Response, baseline: Baseline) {
  // The installed SDK passes these fields through, but does not yet declare them.
  const parsed = diagnosticSchema.safeParse(
    'prompt_cache_diagnostics' in response ? response.prompt_cache_diagnostics : undefined,
  );
  const result = parsed.data;
  return {
    cacheComparedSourceMessageId: baseline.sourceMessageId,
    cacheDiagnostic: result?.type ?? 'not_reported',
    cacheMissReason: result?.type === 'cache_miss' ? result.reason ?? 'unknown' : undefined,
    cacheReusableTokens: result?.comparison_reusable_tokens ?? undefined,
    cacheMissedTokens: result?.cache_missed_tokens ?? undefined,
  };
}

export class PromptCacheDiagnostics {
  private readonly baselines = new Map<number, Baseline>();
  private unsupported = false;

  public async compare(
    client: ResponsesClient, request: ResponseCreateParamsNonStreaming, threadId: number, sourceMessageId: number,
  ) {
    if (this.unsupported) return { response: await client.create(request), metrics: { cacheDiagnostic: 'unsupported' } };

    const previous = this.baselines.get(threadId);
    const baseline = previous && previous.sourceMessageId !== sourceMessageId && Date.now() - previous.savedAt < MAX_AGE_MS
      ? previous : undefined;
    let response: Response;
    if (baseline) {
      const options = { ...request.prompt_cache_options, comparison_response_id: baseline.responseId };
      try {
        response = await client.create({ ...request, prompt_cache_options: options });
      } catch (error) {
        // A deployment that rejects the diagnostic parameter must still serve the original request.
        if (!(error instanceof APIError) || (error.status !== 400 && error.status !== 422)) throw error;
        if (!error.param?.includes('comparison_response_id') && !error.message.includes('comparison_response_id')) throw error;
        this.unsupported = true;
        this.baselines.clear();
        return { response: await client.create(request), metrics: { cacheDiagnostic: 'unsupported' } };
      }
    } else {
      response = await client.create(request);
    }

    if (response.status === 'completed' && response.id) {
      this.baselines.delete(threadId);
      this.baselines.set(threadId, { responseId: response.id, sourceMessageId, savedAt: Date.now() });
      if (this.baselines.size > MAX_THREADS) {
        const oldest = this.baselines.keys().next().value;
        if (oldest !== undefined) this.baselines.delete(oldest);
      }
    }
    return { response, metrics: baseline ? comparisonMetrics(response, baseline) : { cacheDiagnostic: 'baseline' } };
  }
}
