import { generateObject, generateText, streamObject, streamText } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createKrutrim } from '../src/provider';
import { replayFetch } from './support/fixture';
import { chunk, jsonFixture, sseFixture } from './support/sse';

// Fictional model IDs: these tests exercise the decision logic, not claims
// about real Krutrim models (those come only from `npm run probe`).
vi.mock('../src/capabilities.generated', () => ({
  MEASURED_CAPABILITIES: {
    probedAt: '2026-11-30T00:00:00.000Z',
    listedModelIds: null,
    models: {
      'schema-ignored-tools-ok': {
        chat: 'yes',
        jsonSchema: 'ignored',
        jsonSchemaStream: 'ignored',
        toolChoiceNamed: 'yes',
        streamTools: 'yes',
        jsonObject: 'yes',
      },
      'schema-rejected-json-object-ok': {
        chat: 'yes',
        jsonSchema: 'rejected',
        toolChoiceNamed: 'no',
        toolChoiceRequired: 'no',
        jsonObject: 'yes',
      },
      'usage-on-request': { chat: 'yes', stream: 'yes', streamUsage: 'yes', usageInStreamByDefault: 'no' },
      'think-tagger': { chat: 'yes', reasoningFormat: 'think-tags' },
      'blind-model': { chat: 'yes', vision: 'rejected', reasoningEffort: 'rejected' },
    },
  },
}));

const schema = z.object({ city: z.string(), country: z.string() });
const capital = { city: 'New Delhi', country: 'India' };

function completion(message: Record<string, unknown>, finish = 'stop') {
  return jsonFixture(
    {
      id: 'chatcmpl-synthetic',
      object: 'chat.completion',
      created: 1764460800,
      model: 'm',
      choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', ...message } }],
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
    },
    { feature: 'chat', note: 'synthetic completion' },
  );
}

describe('structured output strategy', () => {
  it('sends json_schema in streams for unmeasured models (was silently dropped)', async () => {
    const fetch = replayFetch(
      sseFixture([chunk({ content: JSON.stringify(capital) }), chunk({}, { finish_reason: 'stop' })], {
        feature: 'json_schema_stream',
        note: 'synthetic',
      }),
    );
    const krutrim = createKrutrim({ apiKey: 'test', fetch });
    const result = streamObject({ model: krutrim('never-probed-model'), schema, prompt: 'capital of India?' });
    for await (const _ of result.partialObjectStream) {
      // drain
    }
    expect(await result.object).toEqual(capital);
    expect(fetch.calls[0]!.body).toMatchObject({
      stream: true,
      response_format: { type: 'json_schema', json_schema: { strict: true } },
    });
  });

  it('switches to a forced tool call when json_schema is measured as ignored', async () => {
    const fetch = replayFetch(
      completion(
        { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'json', arguments: JSON.stringify(capital) } }] },
        'tool_calls',
      ),
    );
    const krutrim = createKrutrim({ apiKey: 'test', fetch });
    const result = await generateObject({ model: krutrim('schema-ignored-tools-ok'), schema, prompt: 'capital of India?' });

    expect(result.object).toEqual(capital);
    expect(result.finishReason).toBe('stop');
    expect(result.providerMetadata?.krutrim?.structuredOutputs).toBe('tool');
    const body = fetch.calls[0]!.body as Record<string, any>;
    expect(body.response_format).toBeUndefined();
    expect(body.tools[0].function.name).toBe('json');
    expect(body.tool_choice).toEqual({ type: 'function', function: { name: 'json' } });
  });

  it('streams the object from forced-tool argument deltas', async () => {
    const json = JSON.stringify(capital);
    const fetch = replayFetch(
      sseFixture(
        [
          chunk({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'json', arguments: '' } }] }),
          chunk({ tool_calls: [{ index: 0, function: { arguments: json.slice(0, 9) } }] }),
          chunk({ tool_calls: [{ index: 0, function: { arguments: json.slice(9) } }] }),
          chunk({}, { finish_reason: 'tool_calls' }),
        ],
        { feature: 'stream_tools', note: 'synthetic json tool stream' },
      ),
    );
    const krutrim = createKrutrim({ apiKey: 'test', fetch });
    const result = streamObject({ model: krutrim('schema-ignored-tools-ok'), schema, prompt: 'capital?' });
    const partials: unknown[] = [];
    for await (const p of result.partialObjectStream) partials.push(p);
    expect(await result.object).toEqual(capital);
    expect(partials.length).toBeGreaterThan(1);
  });

  it('falls back to json_object + schema prompt when only JSON mode works', async () => {
    const fetch = replayFetch(completion({ content: JSON.stringify(capital) }));
    const krutrim = createKrutrim({ apiKey: 'test', fetch });
    const result = await generateObject({ model: krutrim('schema-rejected-json-object-ok'), schema, prompt: 'capital?' });

    expect(result.object).toEqual(capital);
    const body = fetch.calls[0]!.body as Record<string, any>;
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.messages[0].role).toBe('system');
    expect(body.messages[0].content).toContain('"city"');
  });

  it('honours an explicit structuredOutputs override', async () => {
    const fetch = replayFetch(completion({ content: JSON.stringify(capital) }));
    const krutrim = createKrutrim({ apiKey: 'test', fetch });
    await generateObject({
      model: krutrim('schema-ignored-tools-ok', { structuredOutputs: 'json_schema' }),
      schema,
      prompt: 'capital?',
    });
    expect((fetch.calls[0]!.body as any).response_format.type).toBe('json_schema');
  });
});

describe('streamed usage', () => {
  const stream = () =>
    sseFixture(
      [
        chunk({ content: 'hi' }),
        chunk({}, { finish_reason: 'stop' }),
        { ...chunk({}), choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } },
      ],
      { feature: 'stream_usage', note: 'synthetic' },
    );

  it('requests usage when measured as needing stream_options', async () => {
    const fetch = replayFetch(stream());
    const result = streamText({ model: createKrutrim({ apiKey: 't', fetch })('usage-on-request'), prompt: 'hi' });
    expect((await result.usage).inputTokens).toBe(3);
    expect((fetch.calls[0]!.body as any).stream_options).toEqual({ include_usage: true });
  });

  it('leaves the request unchanged for unmeasured models', async () => {
    const fetch = replayFetch(stream());
    const result = streamText({ model: createKrutrim({ apiKey: 't', fetch })('never-probed-model'), prompt: 'hi' });
    await result.consumeStream();
    expect((fetch.calls[0]!.body as any).stream_options).toBeUndefined();
  });

  it('lets streamUsage force it on', async () => {
    const fetch = replayFetch(stream());
    const result = streamText({
      model: createKrutrim({ apiKey: 't', fetch })('never-probed-model'),
      prompt: 'hi',
      providerOptions: { krutrim: { streamUsage: true } },
    });
    await result.consumeStream();
    expect((fetch.calls[0]!.body as any).stream_options).toEqual({ include_usage: true });
  });
});

describe('measured reasoning and warnings', () => {
  it('splits <think> reasoning automatically when measured', async () => {
    const fetch = replayFetch(completion({ content: '<think>17×23 = 391</think>\n\n391' }));
    const result = await generateText({ model: createKrutrim({ apiKey: 't', fetch })('think-tagger'), prompt: '17*23?' });
    expect(result.reasoningText).toBe('17×23 = 391');
    expect(result.text).toBe('391');
  });

  it('warns about image input and drops reasoning_effort for models measured to reject them', async () => {
    const fetch = replayFetch(completion({ content: 'red' }));
    const result = await generateText({
      model: createKrutrim({ apiKey: 't', fetch })('blind-model'),
      providerOptions: { krutrim: { reasoningEffort: 'low' } },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'colour?' },
            { type: 'image', image: new Uint8Array([1, 2, 3]), mediaType: 'image/png' },
          ],
        },
      ],
    });
    expect((fetch.calls[0]!.body as any).reasoning_effort).toBeUndefined();
    const messages = result.warnings?.map((w) => JSON.stringify(w)).join('\n') ?? '';
    expect(messages).toContain('Image input is measured as \\"rejected\\"');
    expect(messages).toContain('reasoningEffort');
  });

  it('lets per-call providerOptions override model settings', async () => {
    const fetch = replayFetch(completion({ content: 'ok' }));
    await generateText({
      model: createKrutrim({ apiKey: 't', fetch })('never-probed-model', { user: 'from-settings' }),
      prompt: 'hi',
      providerOptions: { krutrim: { user: 'from-call' } },
    });
    expect((fetch.calls[0]!.body as any).user).toBe('from-call');
  });
});
