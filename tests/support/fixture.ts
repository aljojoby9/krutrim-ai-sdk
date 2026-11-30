/**
 * Wire fixtures: one recorded HTTP exchange with Krutrim Cloud.
 *
 * Fixtures under `tests/fixtures/live/` are recorded from the real API by
 * `scripts/probe.ts` and must never be edited by hand. Fixtures under
 * `tests/fixtures/synthetic/` are hand-written to reproduce a specific edge
 * case and say so in `meta.source`.
 */
export type WireFixture = {
  meta: {
    source: 'live' | 'synthetic';
    /** ISO timestamp of the recording (live) or authoring (synthetic). */
    recordedAt: string;
    feature: string;
    model?: string;
    note?: string;
  };
  request: {
    method: string;
    url: string;
    headers: Record<string, string>;
    /** Parsed JSON body, raw string, or a marker for binary/multipart bodies. */
    body: unknown;
  };
  response: {
    status: number;
    statusText: string;
    headers: Record<string, string>;
    /** Raw response text exactly as received (SSE streams included). */
    body: string;
  };
};

/** Headers that change per request and carry no protocol meaning. */
const VOLATILE_HEADERS = new Set([
  'date',
  'expires',
  'set-cookie',
  'server-timing',
  'alt-svc',
  'akamai-grn',
  'akamai-cache-status',
  'cf-ray',
  'nel',
  'report-to',
  'connection',
  'content-length',
  'x-request-id',
]);

export function normalizeHeaders(
  headers: Headers | Record<string, string> | undefined,
  { redactAuth = true }: { redactAuth?: boolean } = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  const entries: Array<[string, string]> = [];
  if (headers instanceof Headers) headers.forEach((v, k) => entries.push([k, v]));
  else entries.push(...Object.entries(headers));
  for (const [rawKey, value] of entries) {
    const key = rawKey.toLowerCase();
    if (VOLATILE_HEADERS.has(key)) continue;
    if (redactAuth && key === 'authorization') {
      out[key] = value ? 'Bearer <redacted>' : '';
      continue;
    }
    out[key] = value;
  }
  return out;
}

export type ReplayOptions = {
  /**
   * Split the response body into these byte chunks before streaming it.
   * Receives the UTF-8 bytes; return the chunk boundaries. Splitting at
   * arbitrary byte offsets (including inside multi-byte Indic characters)
   * exercises the SSE/UTF-8 decoding path the way a real network does.
   */
  split?: (bytes: Uint8Array) => Uint8Array[];
};

export type ReplayFetch = typeof fetch & {
  /** Request bodies the code under test actually sent, in order. */
  calls: Array<{ url: string; method: string; body: unknown }>;
};

/**
 * A `fetch` that answers each call with the next fixture's recorded response.
 */
export function replayFetch(
  fixtures: WireFixture | WireFixture[],
  options: ReplayOptions = {},
): ReplayFetch {
  const queue = Array.isArray(fixtures) ? [...fixtures] : [fixtures];
  const calls: ReplayFetch['calls'] = [];

  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const rawBody = init?.body;
    let body: unknown = rawBody;
    if (typeof rawBody === 'string') {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = rawBody;
      }
    }
    calls.push({ url, method: init?.method ?? 'GET', body });

    const fixture = queue.shift();
    if (!fixture) {
      throw new Error(`replayFetch: no fixture left for ${url}`);
    }

    const bytes = new TextEncoder().encode(fixture.response.body);
    const chunks = options.split ? options.split(bytes) : [bytes];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });

    return new Response(stream, {
      status: fixture.response.status,
      statusText: fixture.response.statusText,
      headers: fixture.response.headers,
    });
  }) as ReplayFetch;

  fn.calls = calls;
  return fn;
}

/** Split bytes at the given offsets (sorted, deduplicated, in range). */
export function splitAt(bytes: Uint8Array, offsets: number[]): Uint8Array[] {
  const cuts = [...new Set(offsets.filter((o) => o > 0 && o < bytes.length))].sort(
    (a, b) => a - b,
  );
  const out: Uint8Array[] = [];
  let prev = 0;
  for (const cut of cuts) {
    out.push(bytes.slice(prev, cut));
    prev = cut;
  }
  out.push(bytes.slice(prev));
  return out;
}
