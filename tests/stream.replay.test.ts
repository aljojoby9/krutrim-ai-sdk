import type { LanguageModelV3StreamPart } from '@ai-sdk/provider';
import { convertReadableStreamToArray } from '@ai-sdk/provider-utils/test';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { ChatSettings } from '../src/chat/settings';
import { createKrutrim } from '../src/provider';
import { replayFetch, splitAt, type WireFixture } from './support/fixture';
import { chunk, loadFixtures, sseFixture } from './support/sse';

type Normalized = {
  text: string;
  reasoning: string;
  toolCalls: Array<{ name: string; input: string }>;
  finish: string | undefined;
  inputTokens: number | undefined;
  errors: number;
};

async function runStream(
  fixture: WireFixture,
  {
    offsets,
    settings,
    tools,
  }: {
    offsets?: number[];
    settings?: ChatSettings;
    tools?: boolean;
  } = {},
): Promise<{ parts: LanguageModelV3StreamPart[]; result: Normalized }> {
  const fetch = replayFetch(fixture, offsets ? { split: (b) => splitAt(b, offsets) } : {});
  const model = createKrutrim({ apiKey: 'test', fetch })('Krutrim-2', settings);
  const { stream } = await model.doStream({
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    ...(tools
      ? {
          tools: [
            {
              type: 'function',
              name: 'get_weather',
              inputSchema: { type: 'object', properties: { city: { type: 'string' } } },
            },
          ],
        }
      : {}),
  });
  const parts = await convertReadableStreamToArray(stream);
  const result: Normalized = { text: '', reasoning: '', toolCalls: [], finish: undefined, inputTokens: undefined, errors: 0 };
  for (const p of parts) {
    if (p.type === 'text-delta') result.text += p.delta;
    if (p.type === 'reasoning-delta') result.reasoning += p.delta;
    if (p.type === 'tool-call') result.toolCalls.push({ name: p.toolName, input: p.input });
    if (p.type === 'error') result.errors++;
    if (p.type === 'finish') {
      result.finish = p.finishReason.unified;
      result.inputTokens = p.usage.inputTokens.total;
    }
  }
  return { parts, result };
}

const HINDI_TEXT = sseFixture(
  [
    chunk({ role: 'assistant', content: '' }),
    chunk({ content: 'नमस्ते' }),
    chunk({ content: ' दुनिया, ' }),
    chunk({ content: 'আমি ভালো আছি' }),
    chunk({}, { finish_reason: 'stop' }),
    { ...chunk({}), choices: [], usage: { prompt_tokens: 11, completion_tokens: 9, total_tokens: 20 } },
  ],
  { feature: 'stream', note: 'Devanagari + Bengali text with a trailing usage chunk' },
);

const SPLIT_TOOL_CALL = sseFixture(
  [
    chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"ci' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: 'ty": "बेंगलु' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: 'रु"}' } }] }),
    chunk({}, { finish_reason: 'tool_calls' }),
  ],
  { feature: 'stream_tools', note: 'tool arguments split mid-key and mid-word' },
);

const ZERO_ARG_TOOL = sseFixture(
  [
    chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_2', type: 'function', function: { name: 'get_weather', arguments: '' } }] }),
    chunk({}, { finish_reason: 'tool_calls' }),
  ],
  { feature: 'stream_tools', note: 'tool call that streams no arguments at all' },
);

const IMPLICIT_THINK = sseFixture(
  [
    chunk({ content: 'Let me compute 17 × 23 = ' }),
    chunk({ content: '391.</th' }),
    chunk({ content: 'ink>\n\n' }),
    chunk({ content: '391' }),
    chunk({}, { finish_reason: 'stop' }),
  ],
  { feature: 'reasoning', note: 'R1-style output: template opened <think>, closing tag split across chunks' },
);

describe('stream parsing', () => {
  it('decodes Indic text and reads trailing usage', async () => {
    const { result } = await runStream(HINDI_TEXT);
    expect(result.text).toBe('नमस्ते दुनिया, আমি ভালো আছি');
    expect(result.inputTokens).toBe(11);
    expect(result.finish).toBe('stop');
  });

  it('assembles tool arguments split across chunks', async () => {
    const { result } = await runStream(SPLIT_TOOL_CALL, { tools: true });
    expect(result.toolCalls).toEqual([{ name: 'get_weather', input: '{"city": "बेंगलुरु"}' }]);
    expect(result.finish).toBe('tool-calls');
  });

  it('emits a tool call that streamed no arguments (was silently dropped)', async () => {
    const { result } = await runStream(ZERO_ARG_TOOL, { tools: true });
    expect(result.toolCalls).toEqual([{ name: 'get_weather', input: '{}' }]);
  });

  it('splits implicit <think> reasoning out of content when asked', async () => {
    const { result } = await runStream(IMPLICIT_THINK, {
      settings: { extractReasoning: 'think-tags-implicit' },
    });
    expect(result.reasoning).toBe('Let me compute 17 × 23 = 391.');
    expect(result.text).toBe('391');
  });

  it('leaves content untouched when reasoning extraction is off', async () => {
    const { result } = await runStream(IMPLICIT_THINK);
    expect(result.reasoning).toBe('');
    expect(result.text).toContain('</think>');
  });
});

// ------------------------------------------------------------------ property

const liveStreams = loadFixtures('tests/fixtures/live/chat').filter(
  ({ fixture }) =>
    fixture.response.status === 200 &&
    (fixture.response.headers['content-type'] ?? '').includes('event-stream'),
);

const cases: Array<{ name: string; fixture: WireFixture; opts: Parameters<typeof runStream>[1] }> = [
  { name: 'synthetic: Indic text + usage', fixture: HINDI_TEXT, opts: {} },
  { name: 'synthetic: split tool call', fixture: SPLIT_TOOL_CALL, opts: { tools: true } },
  { name: 'synthetic: zero-arg tool', fixture: ZERO_ARG_TOOL, opts: { tools: true } },
  {
    name: 'synthetic: implicit think',
    fixture: IMPLICIT_THINK,
    opts: { settings: { extractReasoning: 'think-tags-implicit' } },
  },
  ...liveStreams.map(({ path, fixture }) => ({
    name: `live: ${path}`,
    fixture,
    opts: { tools: path.includes('tool') },
  })),
];

describe('re-chunking invariance (fast-check)', () => {
  it.skipIf(liveStreams.length > 0)(
    'has no live stream fixtures yet — run `npm run probe` with a key to add them',
    () => {},
  );

  for (const c of cases) {
    it(`same result for any byte-level chunking — ${c.name}`, async () => {
      const { result: baseline } = await runStream(c.fixture, c.opts);
      const len = new TextEncoder().encode(c.fixture.response.body).length;
      await fc.assert(
        fc.asyncProperty(fc.array(fc.integer({ min: 1, max: len - 1 }), { maxLength: 40 }), async (offsets) => {
          const { result } = await runStream(c.fixture, { ...c.opts, offsets });
          expect(result).toEqual(baseline);
        }),
        { numRuns: 150 },
      );
    });
  }
});
