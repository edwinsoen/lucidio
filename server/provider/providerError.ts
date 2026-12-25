import type { GenerationProviderTask, GenerationUsage } from '../contracts.js';

export interface ProviderErrorOptions extends ErrorOptions {
  usage?: GenerationUsage;
  providerTask?: GenerationProviderTask;
  usageChecked?: boolean;
}

/**
 * Base class for sanitized provider-returned failure errors that are safe to
 * surface to the client UI, along with any usage/cost and provider task
 * metadata captured before or at the time of failure.
 */
export class ProviderError extends Error {
  readonly usage?: GenerationUsage;
  readonly providerTask?: GenerationProviderTask;
  readonly usageChecked?: boolean;

  constructor(readonly publicMessage: string, options?: ProviderErrorOptions) {
    super(publicMessage, options);
    this.name = 'ProviderError';
    if (options?.usage) this.usage = options.usage;
    if (options?.providerTask) this.providerTask = options.providerTask;
    if (options?.usageChecked) this.usageChecked = true;
  }
}

export function redactProviderSecrets(value: string): string {
  return value
    .replace(/x-goog-api-key[:=]?\s*\S+/gi, 'x-goog-api-key: [redacted]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/AWS4-HMAC-SHA256 Credential=\S+/gi, 'AWS4-HMAC-SHA256 Credential=[redacted]')
    .replace(/[?&]key=[^&\s]+/gi, '?key=[redacted]')
    .replace(/https?:\/\/\S+/gi, '[redacted-url]');
}

export function sanitizeProviderErrorMessage(value: string, fallback = ''): string {
  const cleaned = redactProviderSecrets(value)
    .trim()
    .replace(/^Error:\s*/i, '')
    .replace(/^BytePlus\s+(?:video|image)\s+(?:task|generation)\s+failed:\s*/i, '')
    .replace(/^OpenRouter\s+video\s+(?:task|job)\s+failed:\s*/i, '')
    .replace(/\b(?:request|trace|task|job|log|event|session|generation|operation|interaction)[\s_-]*id\b\s*(?:[:=]|\s+)\s*["']?[A-Za-z0-9][A-Za-z0-9._:/-]*["']?/gi, '')
    .replace(/\b(?:requestId|traceId|taskId|jobId|logId|eventId|sessionId|generationId|operationId|interactionId)\b\s*(?:[:=]|\s+)\s*["']?[A-Za-z0-9][A-Za-z0-9._:/-]*["']?/gi, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\[\s*\]/g, '')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .replace(/[\s,;:.-]+$/g, '')
    .trim()
    .slice(0, 300);
  return cleaned || fallback;
}
