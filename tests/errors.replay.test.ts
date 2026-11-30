import { APICallError, generateText } from 'ai';
import { describe, expect, it } from 'vitest';
import { createKrutrim } from '../src/provider';
import { replayFetch } from './support/fixture';
import { jsonFixture, loadFixture } from './support/sse';

const LIVE = 'tests/fixtures/live/errors';

async function captureError(fn: () => Promise<unknown>): Promise<APICallError> {
  try {
    await fn();
  } catch (e) {
    if (APICallError.isInstance(e)) return e;
    throw e;
  }
  throw new Error('expected the call to fail');
}

describe('error handling against recorded Krutrim responses', () => {
  it('surfaces the real message for an invalid key on chat (live fixture)', async () => {
    // Before the fix the SDK produced an EMPTY message here: the body's
    // `message` is an object, the old schema rejected it, and Krutrim's edge
    // sends no reason phrase to fall back on.
    const fixture = loadFixture(`${LIVE}/bad_key_chat.json`);
    const krutrim = createKrutrim({ apiKey: 'test', fetch: replayFetch(fixture) });

    const err = await captureError(() =>
      generateText({ model: krutrim('Krutrim-2'), prompt: 'hi', maxRetries: 0 }),
    );

    expect(err.statusCode).toBe(401);
    expect(err.isRetryable).toBe(false);
    expect(err.message).toMatch(/^Session Expired: Your session has expired/);
    expect(err.message).toContain('invalid, revoked or mistyped API key');
    expect(err.message).toContain('KRUTRIM_API_KEY');
    expect(err.data).toMatchObject({ message: { Heading: 'Session Expired' } });
  });

  it('surfaces the real message for an invalid key on Language Labs (live fixture)', async () => {
    const fixture = loadFixture(`${LIVE}/bad_key_languagelabs.json`);
    const krutrim = createKrutrim({ apiKey: 'test', fetch: replayFetch(fixture) });

    const err = await captureError(() =>
      generateText({
        model: krutrim.translation({ from: 'en-IN', to: 'hi-IN' }),
        prompt: 'hi',
        maxRetries: 0,
      }),
    );

    expect(err.statusCode).toBe(401);
    expect(err.message).toContain('Session Expired');
    expect(err.message).toContain('KRUTRIM_API_KEY');
  });

  it('explains a missing Authorization header (live fixture, HTTP 400)', async () => {
    const fixture = loadFixture(`${LIVE}/missing_auth.json`);
    const krutrim = createKrutrim({ apiKey: 'test', fetch: replayFetch(fixture) });

    const err = await captureError(() =>
      generateText({ model: krutrim('Krutrim-2'), prompt: 'hi', maxRetries: 0 }),
    );

    expect(err.statusCode).toBe(400);
    expect(err.message).toMatch(/^Authorization header is missing/);
    expect(err.message).toContain('KRUTRIM_API_KEY');
  });

  it('uses the HTTP status for guidance even when the text has no keyword', async () => {
    // Before the fix, status codes never reached the tip logic.
    const fixture = jsonFixture(
      { error: { message: 'slow down' } },
      { feature: 'errors', note: '429 whose text lacks rate-limit keywords' },
      { status: 429 },
    );
    const krutrim = createKrutrim({ apiKey: 'test', fetch: replayFetch(fixture) });

    const err = await captureError(() =>
      generateText({ model: krutrim('Krutrim-2'), prompt: 'hi', maxRetries: 0 }),
    );

    expect(err.isRetryable).toBe(true);
    expect(err.message).toMatch(/^slow down/);
    expect(err.message).toContain('Rate limit');
  });

  it('keeps the text of a non-JSON error page', async () => {
    const fixture = jsonFixture(
      '<html><body><h1>502 Bad Gateway</h1></body></html>',
      { feature: 'errors', note: 'HTML error page from an edge proxy' },
      { status: 502, contentType: 'text/html' },
    );
    const krutrim = createKrutrim({ apiKey: 'test', fetch: replayFetch(fixture) });

    const err = await captureError(() =>
      generateText({ model: krutrim('Krutrim-2'), prompt: 'hi', maxRetries: 0 }),
    );

    expect(err.statusCode).toBe(502);
    expect(err.message).toMatch(/^502 Bad Gateway/);
    expect(err.message).toContain('server error');
  });

  it('never produces an empty message, even for an empty body', async () => {
    const fixture = jsonFixture('', { feature: 'errors', note: 'empty 503' }, { status: 503 });
    const krutrim = createKrutrim({ apiKey: 'test', fetch: replayFetch(fixture) });

    const err = await captureError(() =>
      generateText({ model: krutrim('Krutrim-2'), prompt: 'hi', maxRetries: 0 }),
    );

    expect(err.message).toMatch(/^Krutrim API error \(HTTP 503\)/);
  });
});
