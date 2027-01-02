import type { HttpMethod, RetryConfig } from '../core/types';
import { DEFAULT_RETRYABLE_HTTP_METHODS, DEFAULT_RETRY_CONFIG } from '../core/types';
import { isRetryableError } from '../errors';

export { DEFAULT_RETRYABLE_HTTP_METHODS, DEFAULT_RETRY_CONFIG };

export function isHttpMethodRetryable(
  method: string | undefined,
  config?: Pick<RetryConfig, 'retryableMethods'>
): boolean {
  if (!method) {
    return true;
  }
  const allowed = config?.retryableMethods ?? DEFAULT_RETRYABLE_HTTP_METHODS;
  const normalized = method.trim().toUpperCase() as HttpMethod;
  return allowed.includes(normalized);
}

/**
 * Errors raised by a non-idempotent transport call (POST/PATCH) must never be
 * replayed by a legacy auto-retry wrapper that does not know the HTTP method.
 * Older generated SDK clients call `withRetry(fn, { maxRetries: 3 })` without
 * the third `method` argument; the transport marks those failures here so the
 * default retry policy refuses to replay the command while still retrying
 * idempotent requests.
 */
const nonRetryableRequestErrors = new WeakSet<object>();

export function markRequestErrorNonRetryable(error: unknown): void {
  if (error !== null && typeof error === 'object') {
    nonRetryableRequestErrors.add(error);
  }
}

export function isNonRetryableRequestError(error: unknown): boolean {
  return error !== null && typeof error === 'object' && nonRetryableRequestErrors.has(error);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function calculateDelay(
  attempt: number,
  baseDelay: number,
  backoff: RetryConfig['retryBackoff'],
  maxDelay: number
): number {
  let delay: number;

  switch (backoff) {
    case 'fixed':
      delay = baseDelay;
      break;
    case 'linear':
      delay = baseDelay * attempt;
      break;
    case 'exponential':
      delay = baseDelay * Math.pow(2, attempt - 1);
      break;
    default:
      delay = baseDelay;
  }

  return Math.min(delay, maxDelay);
}

export function shouldRetry(
  error: Error,
  attempt: number,
  config: RetryConfig,
  method?: string
): boolean {
  if (attempt >= config.maxRetries) {
    return false;
  }

  if (!isHttpMethodRetryable(method, config)) {
    return false;
  }

  if (config.retryCondition) {
    return config.retryCondition(error, attempt);
  }

  return isRetryableError(error);
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  config: Partial<RetryConfig> = {},
  method?: string
): Promise<T> {
  const fullConfig: RetryConfig = {
    ...DEFAULT_RETRY_CONFIG,
    ...config,
    retryableMethods: config.retryableMethods ?? DEFAULT_RETRYABLE_HTTP_METHODS,
  };
  const hasExplicitRetryPolicy =
    config.retryCondition !== undefined || config.retryableMethods !== undefined;

  let lastError: Error | undefined;
  let attempt = 0;

  while (attempt <= fullConfig.maxRetries) {
    try {
      return await fn();
    } catch (error) {
      lastError = error as Error;
      attempt++;

      // Legacy generated clients omit `method`. The transport marks failed
      // POST/PATCH calls so those commands are attempted exactly once unless
      // the caller supplied an explicit retry policy.
      if (method === undefined && !hasExplicitRetryPolicy && isNonRetryableRequestError(lastError)) {
        throw lastError;
      }

      if (!shouldRetry(lastError, attempt, fullConfig, method)) {
        throw lastError;
      }

      const delay = calculateDelay(
        attempt,
        fullConfig.retryDelay,
        fullConfig.retryBackoff,
        fullConfig.maxRetryDelay
      );

      await sleep(delay);
    }
  }

  throw lastError;
}

export function createRetryConfig(config?: Partial<RetryConfig>): RetryConfig {
  return {
    ...DEFAULT_RETRY_CONFIG,
    ...config,
    retryableMethods: config?.retryableMethods ?? DEFAULT_RETRYABLE_HTTP_METHODS,
  };
}
