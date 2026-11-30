import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  normalizeHeaders,
  type WireFixture,
} from '../../tests/support/fixture.ts';

const TEXTUAL = /json|text|event-stream|xml|javascript/i;

function parseBody(body: unknown): unknown {
  if (body == null) return null;
  if (typeof body === 'string') {
    try {
      return JSON.parse(body);
    } catch {
      return body;
    }
  }
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    const fields: Record<string, string> = {};
    for (const [k, v] of body.entries()) {
      fields[k] =
        typeof v === 'string' ? v : `<binary ${v.type || 'blob'} ${v.size} bytes>`;
    }
    return { __multipart: fields };
  }
  return `<${Object.prototype.toString.call(body)}>`;
}

export type RecordedExchange = {
  fixture: WireFixture;
  /** Wall-clock milliseconds from request to the last response byte. */
  ms: number;
};

/**
 * Perform a request and capture it as a {@link WireFixture}.
 *
 * Binary responses (audio) are summarised rather than stored, so fixtures stay
 * small and diffable.
 */
export async function recordRequest(
  url: string,
  init: RequestInit,
  meta: WireFixture['meta'],
): Promise<RecordedExchange & { response: Response; rawBytes: Uint8Array }> {
  const started = performance.now();
  const response = await fetch(url, init);
  const rawBytes = new Uint8Array(await response.arrayBuffer());
  const ms = Math.round(performance.now() - started);
  const contentType = response.headers.get('content-type') ?? '';
  const body = TEXTUAL.test(contentType) || rawBytes.length === 0
    ? new TextDecoder().decode(rawBytes)
    : `<binary ${contentType} ${rawBytes.length} bytes>`;

  const fixture: WireFixture = {
    meta,
    request: {
      method: init.method ?? 'GET',
      url,
      headers: normalizeHeaders(init.headers as Record<string, string>),
      body: parseBody(init.body),
    },
    response: {
      status: response.status,
      statusText: response.statusText,
      headers: normalizeHeaders(response.headers),
      body,
    },
  };

  // Hand back a fresh Response so callers can still read the body.
  const replay = new Response(rawBytes, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  return { fixture, ms, response: replay, rawBytes };
}

/**
 * A `fetch` that records every exchange it performs. Pass it to
 * `createKrutrim({ fetch })` to capture what the SDK itself sends.
 */
export function recordingFetch(
  onRecord: (exchange: RecordedExchange) => void,
  meta: () => WireFixture['meta'],
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const { fixture, ms, response } = await recordRequest(url, init ?? {}, meta());
    onRecord({ fixture, ms });
    return response;
  }) as typeof fetch;
}

export function writeFixture(path: string, fixture: WireFixture): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`);
}
