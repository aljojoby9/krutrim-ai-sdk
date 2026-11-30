import { APICallError } from '@ai-sdk/provider';
import {
  extractResponseHeaders,
  type ResponseHandler,
} from '@ai-sdk/provider-utils';
import { z } from 'zod';

/**
 * Error payloads Krutrim Cloud is known to return.
 *
 * Observed on the wire (see tests/fixtures/live/errors/):
 * - `{"message":"Authorization header is missing"}` (400, text/plain)
 * - `{"message":{"Heading":"Session Expired","message":"…","CTA":"Log In"}}`
 *   for an invalid API key (401, text/plain)
 * plus OpenAI-style `{"error":{"message":…}}` and Language Labs
 * `{"detail":{"info":…}}` bodies.
 */
export const krutrimErrorDataSchema = z
  .object({
    error: z
      .union([
        z.string(),
        z
          .object({
            message: z.string().optional(),
            type: z.string().nullish(),
            code: z.union([z.string(), z.number()]).nullish(),
            param: z.string().nullish(),
          })
          .passthrough(),
      ])
      .nullish(),
    message: z
      .union([
        z.string(),
        z
          .object({
            Heading: z.string().optional(),
            message: z.string().optional(),
            CTA: z.string().optional(),
          })
          .passthrough(),
      ])
      .nullish(),
    status: z.union([z.string(), z.number()]).nullish(),
    detail: z
      .union([
        z.string(),
        z.object({ info: z.string().optional() }).passthrough(),
        z.array(z.unknown()),
      ])
      .nullish(),
    code: z.union([z.string(), z.number()]).nullish(),
  })
  .passthrough();

export type KrutrimErrorData = z.infer<typeof krutrimErrorDataSchema>;

/** Pull the most specific human-readable message out of any known shape. */
export function extractKrutrimErrorMessage(data: KrutrimErrorData): string {
  if (typeof data.error === 'string' && data.error.length > 0) return data.error;
  if (data.error && typeof data.error === 'object' && data.error.message) {
    return data.error.message;
  }
  if (typeof data.message === 'string' && data.message.length > 0) {
    return data.message;
  }
  if (data.message && typeof data.message === 'object') {
    const { Heading, message } = data.message;
    if (Heading && message) return `${Heading}: ${message}`;
    if (message || Heading) return (message ?? Heading)!;
  }
  if (typeof data.detail === 'string' && data.detail.length > 0) return data.detail;
  if (data.detail && !Array.isArray(data.detail) && typeof data.detail === 'object' && data.detail.info) {
    return data.detail.info;
  }
  if (Array.isArray(data.detail) && data.detail.length > 0) {
    return JSON.stringify(data.detail);
  }
  return '';
}

/**
 * Enrich raw API errors with India / Krutrim-specific guidance.
 */
export function enhanceKrutrimErrorMessage(
  rawMessage: string,
  statusCode?: number,
): string {
  const lower = rawMessage.toLowerCase();
  const tips: string[] = [];

  if (
    statusCode === 401 ||
    lower.includes('unauthorized') ||
    lower.includes('invalid api key') ||
    lower.includes('authentication') ||
    lower.includes('authorization header') ||
    lower.includes('api key')
  ) {
    if (lower.includes('session expired') || lower.includes('session has expired')) {
      tips.push(
        'Krutrim Cloud answers an invalid, revoked or mistyped API key with this "Session Expired" console message — it is not about a browser session.',
      );
    }
    tips.push(
      'Check KRUTRIM_API_KEY or KRUTRIM_CLOUD_API_KEY (console: https://cloud.olakrutrim.com).',
      'Keys can be regenerated under Key Management → Model API Keys.',
    );
  }

  if (statusCode === 403 || lower.includes('forbidden') || lower.includes('region')) {
    tips.push(
      'This model or endpoint may be restricted to supported regions / account tiers.',
      'Confirm your Krutrim Cloud account has access in the console.',
    );
  }

  if (
    statusCode === 429 ||
    lower.includes('rate limit') ||
    lower.includes('too many requests') ||
    lower.includes('quota')
  ) {
    tips.push(
      'Rate limit or quota exceeded. Back off and retry with exponential delay.',
      'Billing is typically INR-based on Krutrim Cloud — top up credits under Usage & Transactions if balance is low.',
    );
  }

  if (
    lower.includes('insufficient') ||
    lower.includes('credit') ||
    lower.includes('balance') ||
    lower.includes('payment') ||
    lower.includes('billing')
  ) {
    tips.push(
      'Krutrim Cloud usage is billed in INR. Add credits at https://cloud.olakrutrim.com (Usage & Transactions).',
    );
  }

  if (
    lower.includes('model') &&
    (lower.includes('not found') ||
      lower.includes('invalid') ||
      lower.includes('does not exist') ||
      lower.includes('unknown'))
  ) {
    tips.push(
      'Copy the exact model string from the Model Catalogue (case-sensitive).',
      'Try aliases like "krutrim-2" → "Krutrim-2", or pass the catalogue ID directly.',
    );
  }

  if (statusCode === 404) {
    tips.push(
      'Verify baseURL is https://cloud.olakrutrim.com/v1 for chat/embeddings.',
      'Language Labs (Bhashik) uses https://cloud.olakrutrim.com/api/v1/...',
    );
  }

  if (statusCode != null && statusCode >= 500) {
    tips.push(
      'Krutrim API returned a server error. Retry shortly; check status in the console if it persists.',
    );
  }

  if (tips.length === 0) {
    return rawMessage;
  }

  return `${rawMessage}\n\n💡 Krutrim tips:\n${tips.map((t) => `  • ${t}`).join('\n')}`;
}

function fallbackMessage(statusCode: number, statusText: string): string {
  // Krutrim's edge sends no reason phrase, so statusText is usually "".
  return statusText || `Krutrim API error (HTTP ${statusCode})`;
}

/**
 * Failed-response handler for every Krutrim endpoint.
 *
 * Unlike `createJsonErrorResponseHandler`, this never drops the server's
 * message when the body does not match a schema, accepts the text/plain
 * bodies Krutrim actually sends, and passes the HTTP status into the
 * guidance so status-based tips fire.
 */
export const krutrimFailedResponseHandler: ResponseHandler<APICallError> = async ({
  response,
  url,
  requestBodyValues,
}) => {
  const responseHeaders = extractResponseHeaders(response);
  const responseBody = await response.text();
  const statusCode = response.status;

  let data: KrutrimErrorData | undefined;
  let raw = '';
  if (responseBody.trim() !== '') {
    try {
      const parsed = krutrimErrorDataSchema.safeParse(JSON.parse(responseBody));
      if (parsed.success) {
        data = parsed.data;
        raw = extractKrutrimErrorMessage(parsed.data);
      }
    } catch {
      // Not JSON: an HTML error page or plain text from the edge.
    }
    if (!raw) {
      raw = responseBody.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
    }
  }

  return {
    responseHeaders,
    value: new APICallError({
      message: enhanceKrutrimErrorMessage(
        raw || fallbackMessage(statusCode, response.statusText),
        statusCode,
      ),
      url,
      requestBodyValues,
      statusCode,
      responseHeaders,
      responseBody,
      data,
    }),
  };
};
