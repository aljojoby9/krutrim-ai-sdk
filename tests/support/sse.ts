import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { WireFixture } from './fixture';

const SYNTHETIC_AT = '2026-11-30T00:00:00.000Z';

/** A hand-written SSE fixture. `meta.source` is always `synthetic`. */
export function sseFixture(
  chunks: unknown[],
  meta: { feature: string; note: string },
): WireFixture {
  const body = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`;
  return {
    meta: { source: 'synthetic', recordedAt: SYNTHETIC_AT, ...meta },
    request: { method: 'POST', url: 'https://cloud.olakrutrim.com/v1/chat/completions', headers: {}, body: null },
    response: {
      status: 200,
      statusText: '',
      headers: { 'content-type': 'text/event-stream' },
      body,
    },
  };
}

/** A hand-written JSON (or raw text) fixture. */
export function jsonFixture(
  body: unknown,
  meta: { feature: string; note: string },
  { status = 200, contentType = 'application/json' }: { status?: number; contentType?: string } = {},
): WireFixture {
  return {
    meta: { source: 'synthetic', recordedAt: SYNTHETIC_AT, ...meta },
    request: { method: 'POST', url: 'https://cloud.olakrutrim.com/v1/chat/completions', headers: {}, body: null },
    response: {
      status,
      statusText: '',
      headers: { 'content-type': contentType },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    },
  };
}

export function chunk(
  delta: Record<string, unknown>,
  extra: { finish_reason?: string | null; usage?: unknown } = {},
) {
  return {
    id: 'chatcmpl-synthetic',
    object: 'chat.completion.chunk',
    created: 1764460800,
    model: 'Krutrim-2',
    choices: [{ index: 0, delta, finish_reason: extra.finish_reason ?? null }],
    ...(extra.usage ? { usage: extra.usage } : {}),
  };
}

/** Every recorded fixture under a directory (recursively). */
export function loadFixtures(dir: string): Array<{ path: string; fixture: WireFixture }> {
  if (!existsSync(dir)) return [];
  const out: Array<{ path: string; fixture: WireFixture }> = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...loadFixtures(p));
    else if (name.endsWith('.json')) {
      out.push({ path: p, fixture: JSON.parse(readFileSync(p, 'utf8')) as WireFixture });
    }
  }
  return out;
}

export function loadFixture(path: string): WireFixture {
  return JSON.parse(readFileSync(path, 'utf8')) as WireFixture;
}
