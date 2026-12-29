import OpenAI, { APIConnectionError, APIConnectionTimeoutError, APIError } from 'openai';
import type { Logger } from 'pino';
import type { AppConfig } from '../config/config.js';
import { startTimer } from '../logger.js';
import type { ResponsesClient } from './AgentRuntime.js';

const SLOW_REQUEST_MS = 15_000;

export function createModelClient(config: AppConfig['openai']) {
  // A generation may still be running when the HTTP client times out. Don't replay it.
  const client = new OpenAI({ apiKey: config.apiKey, timeout: config.timeoutMs, maxRetries: 0, logLevel: 'off' });
  return {
    responses: client.responses,
    startupFields: { model: config.model, openaiTimeoutMs: client.timeout, openaiMaxRetries: client.maxRetries },
  };
}

function failureReason(error: unknown) {
  if (error instanceof APIConnectionTimeoutError) return 'timeout';
  if (error instanceof APIConnectionError) return 'connection';
  if (!(error instanceof APIError)) return 'unknown';
  if (error.status === 408 || error.status === 504) return 'timeout';
  if (error.status === 429) return 'rate_limit';
  if (error.status === 401 || error.status === 403) return 'access';
  if (error.status && error.status >= 500) return 'server';
  return 'request';
}

// The original API error may contain request text. Only propagate safe diagnostics to outer logs and notification retries.
export class ModelRequestError extends Error {
  public readonly metrics;

  public constructor(error: unknown, openaiMs: number, openaiAttempts: number, public readonly step?: number) {
    const reason = failureReason(error);
    super(`OpenAI request failed (${reason})`);
    this.name = 'ModelRequestError';
    this.metrics = {
      openaiMs, openaiAttempts, reason,
      errorType: error instanceof APIError ? error.constructor.name : 'unknown',
      httpStatus: error instanceof APIError && typeof error.status === 'number' ? error.status : undefined,
    };
  }
}

export async function observeModelRequest<T>(
  client: ResponsesClient,
  logger: Logger,
  fields: { model: string; threadId: number; step?: number; sourceMessageId?: number | undefined; notificationId?: number | undefined },
  run: (tracked: ResponsesClient) => Promise<T>,
) {
  const elapsed = startTimer();
  let openaiAttempts = 0;
  const warning = setTimeout(() => {
    logger.warn({ ...fields, openaiMs: elapsed(), openaiAttempts }, 'OpenAI request still pending');
  }, SLOW_REQUEST_MS).unref();
  try {
    // Count the explicit cache comparison fallback as part of the same step.
    const result = await run({ create: (parameters) => {
      openaiAttempts += 1;
      return client.create(parameters);
    } });
    return { result, openaiMs: elapsed() };
  } catch (error) {
    throw new ModelRequestError(error, elapsed(), openaiAttempts, fields.step);
  } finally {
    clearTimeout(warning);
  }
}
