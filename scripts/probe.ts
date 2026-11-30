/**
 * Krutrim Cloud capability probe.
 *
 * Sends raw requests to the live API for every model × feature, records each
 * exchange as a fixture under tests/fixtures/live/, and writes a measured
 * capability matrix to probe/capabilities.json plus a human report in
 * probe/REPORT.md. `scripts/gen-capabilities.ts` turns the JSON into
 * src/capabilities.generated.ts.
 *
 * Usage (key read from .env or the environment, never printed):
 *   npm run probe                         # full run
 *   npm run probe -- --keyless            # error-shape probes only, no key needed
 *   npm run probe -- --models Krutrim-2,DeepSeek-R1 --features plain,tools
 *   npm run probe -- --dry-run            # list planned calls, send nothing
 *   npm run probe -- --max-calls 150 --max-tokens 120000
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';
import { parseArgs } from 'node:util';
import { generateText, experimental_generateSpeech, experimental_transcribe } from 'ai';
import {
  createKrutrim,
  KRUTRIM_CHAT_MODELS,
  KRUTRIM_EMBEDDING_MODELS,
  KRUTRIM_DEFAULT_BASE_URL,
  KRUTRIM_DEFAULT_API_HOST,
} from 'krutrim-ai-sdk';
import type { WireFixture } from '../tests/support/fixture.ts';
import { recordRequest, recordingFetch, writeFixture } from './lib/record.ts';

// ---------------------------------------------------------------- arguments

const { values: args } = parseArgs({
  options: {
    keyless: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    models: { type: 'string' },
    features: { type: 'string' },
    'max-calls': { type: 'string', default: '300' },
    'max-tokens': { type: 'string', default: '200000' },
    concurrency: { type: 'string', default: '3' },
    'base-url': { type: 'string', default: KRUTRIM_DEFAULT_BASE_URL },
    'api-host': { type: 'string', default: KRUTRIM_DEFAULT_API_HOST },
  },
});

const API_KEY =
  process.env.KRUTRIM_API_KEY?.trim() || process.env.KRUTRIM_CLOUD_API_KEY?.trim();
const KEYLESS = args.keyless || !API_KEY;
const BASE = args['base-url']!.replace(/\/$/, '');
const HOST = args['api-host']!.replace(/\/$/, '');
const MAX_CALLS = Number(args['max-calls']);
const MAX_TOKENS = Number(args['max-tokens']);
const CONCURRENCY = Math.max(1, Number(args.concurrency));
const FIXTURE_DIR = 'tests/fixtures/live';
const RECORDED_AT = new Date().toISOString();

if (!args.keyless && !API_KEY) {
  console.warn(
    'No KRUTRIM_API_KEY / KRUTRIM_CLOUD_API_KEY found (checked env and .env). ' +
      'Running keyless: only error-shape probes will run.',
  );
}

// ---------------------------------------------------------------- budget

let callsMade = 0;
let tokensUsed = 0;
function budgetLeft(): boolean {
  return callsMade < MAX_CALLS && tokensUsed < MAX_TOKENS;
}
function chargeUsage(usage: unknown) {
  const u = usage as { total_tokens?: number; prompt_tokens?: number; completion_tokens?: number } | undefined;
  if (!u) return;
  tokensUsed += u.total_tokens ?? (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0);
}

// ---------------------------------------------------------------- helpers

type Verdict = 'yes' | 'no' | 'rejected' | 'ignored' | 'error' | 'skipped';

type ProbeResult = {
  verdict: Verdict;
  detail?: string;
  fixture?: string;
  status?: number;
  ms?: number;
  extra?: Record<string, unknown>;
};

function slug(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]+/g, '_');
}

function authHeaders(key: string | undefined = API_KEY): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...(key ? { Authorization: `Bearer ${key}` } : {}),
  };
}

function parseSse(text: string): unknown[] {
  const events: unknown[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      events.push(JSON.parse(data));
    } catch {
      events.push({ __unparsable: data });
    }
  }
  return events;
}

function safeJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function errorText(body: string): string {
  const parsed = safeJson(body);
  if (!parsed) return body.slice(0, 300);
  const m = parsed.error?.message ?? parsed.error ?? parsed.message ?? parsed.detail;
  return (typeof m === 'string' ? m : JSON.stringify(m ?? parsed)).slice(0, 300);
}

/** Solid-colour PNG built in-process (no external image needed). */
function solidPng(r: number, g: number, b: number, size = 32): string {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array(size).fill([r, g, b]).flat())]);
  const raw = Buffer.concat(Array(size).fill(row));
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return png.toString('base64');
}

async function send(
  feature: string,
  model: string | undefined,
  url: string,
  init: RequestInit,
  note?: string,
): Promise<{ fixture: WireFixture; path: string; ms: number; body: string; status: number }> {
  callsMade++;
  const meta: WireFixture['meta'] = { source: 'live', recordedAt: RECORDED_AT, feature, model, note };
  const { fixture, ms } = await recordRequest(url, init, meta);
  const path = `${FIXTURE_DIR}/${feature}/${slug(model ?? 'none')}.json`;
  writeFixture(path, fixture);
  return { fixture, path, ms, body: fixture.response.body, status: fixture.response.status };
}

// ---------------------------------------------------------------- chat features

const WEATHER_TOOL = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'Get the current weather for a city in India.',
    parameters: {
      type: 'object',
      properties: { city: { type: 'string', description: 'City name, e.g. Bengaluru' } },
      required: ['city'],
      additionalProperties: false,
    },
  },
};

const CAPITAL_SCHEMA = {
  type: 'object',
  properties: {
    city: { type: 'string' },
    country: { type: 'string' },
  },
  required: ['city', 'country'],
  additionalProperties: false,
};

type ChatFeature = {
  name: string;
  stream: boolean;
  body: (model: string) => Record<string, unknown>;
  judge: (r: { status: number; body: string }) => Omit<ProbeResult, 'fixture' | 'ms'>;
};

function judgeJsonContent(content: string | undefined): Verdict {
  const parsed = content ? safeJson(content.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')) : undefined;
  if (parsed && typeof parsed === 'object' && 'city' in parsed && 'country' in parsed) {
    // Fenced output means the server did not enforce JSON mode.
    return /^\s*```/.test(content ?? '') ? 'ignored' : 'yes';
  }
  return 'ignored';
}

function streamText(events: any[]): { content: string; reasoning: string; toolDeltas: any[]; usage: any; finish?: string } {
  let content = '';
  let reasoning = '';
  const toolDeltas: any[] = [];
  let usage: any;
  let finish: string | undefined;
  for (const e of events) {
    if (e?.usage) usage = e.usage;
    const choice = e?.choices?.[0];
    if (choice?.finish_reason) finish = choice.finish_reason;
    const d = choice?.delta;
    if (!d) continue;
    if (d.content) content += d.content;
    if (d.reasoning_content) reasoning += d.reasoning_content;
    if (d.reasoning) reasoning += d.reasoning;
    if (d.tool_calls) toolDeltas.push(...d.tool_calls);
  }
  return { content, reasoning, toolDeltas, usage, finish };
}

const CHAT_FEATURES: ChatFeature[] = [
  {
    name: 'plain',
    stream: false,
    body: (model) => ({
      model,
      messages: [{ role: 'user', content: 'Reply with exactly one word: pong' }],
      max_tokens: 64,
    }),
    judge: ({ status, body }) => {
      if (status !== 200) return { verdict: status < 500 ? 'rejected' : 'error', status, detail: errorText(body) };
      const j = safeJson(body);
      const msg = j?.choices?.[0]?.message;
      const content: string = msg?.content ?? '';
      chargeUsage(j?.usage);
      return {
        verdict: content.trim() ? 'yes' : 'no',
        status,
        extra: {
          sample: content.slice(0, 120),
          finishReason: j?.choices?.[0]?.finish_reason,
          usageKeys: j?.usage ? Object.keys(j.usage) : null,
          responseModel: j?.model,
          thinkTagsInContent: /<think>/i.test(content),
        },
      };
    },
  },
  {
    name: 'stream',
    stream: true,
    body: (model) => ({
      model,
      messages: [{ role: 'user', content: 'Count from 1 to 5, separated by spaces.' }],
      max_tokens: 64,
      stream: true,
    }),
    judge: ({ status, body }) => {
      if (status !== 200) return { verdict: status < 500 ? 'rejected' : 'error', status, detail: errorText(body) };
      const events = parseSse(body);
      const s = streamText(events as any[]);
      chargeUsage(s.usage);
      return {
        verdict: s.content ? 'yes' : 'no',
        status,
        extra: {
          chunks: events.length,
          usageWithoutStreamOptions: s.usage != null,
          finishReason: s.finish,
          doneSentinel: body.includes('[DONE]'),
        },
      };
    },
  },
  {
    name: 'stream_usage',
    stream: true,
    body: (model) => ({
      model,
      messages: [{ role: 'user', content: 'Say hi.' }],
      max_tokens: 16,
      stream: true,
      stream_options: { include_usage: true },
    }),
    judge: ({ status, body }) => {
      if (status !== 200) return { verdict: status < 500 ? 'rejected' : 'error', status, detail: errorText(body) };
      const s = streamText(parseSse(body) as any[]);
      chargeUsage(s.usage);
      return {
        verdict: s.usage?.prompt_tokens != null ? 'yes' : 'ignored',
        status,
        extra: { usage: s.usage ?? null },
      };
    },
  },
  ...(['auto', 'required', 'named'] as const).map(
    (mode): ChatFeature => ({
      name: mode === 'auto' ? 'tools' : `tool_${mode}`,
      stream: false,
      body: (model) => ({
        model,
        messages: [{ role: 'user', content: 'What is the weather in Bengaluru right now?' }],
        tools: [WEATHER_TOOL],
        tool_choice:
          mode === 'named' ? { type: 'function', function: { name: 'get_weather' } } : mode,
        max_tokens: 200,
      }),
      judge: ({ status, body }) => {
        if (status !== 200) return { verdict: status < 500 ? 'rejected' : 'error', status, detail: errorText(body) };
        const j = safeJson(body);
        chargeUsage(j?.usage);
        const calls = j?.choices?.[0]?.message?.tool_calls ?? [];
        const first = calls[0];
        const content: string = j?.choices?.[0]?.message?.content ?? '';
        return {
          verdict: calls.length > 0 ? 'yes' : 'ignored',
          status,
          extra: {
            count: calls.length,
            hasId: first ? first.id != null : null,
            argumentsValidJson: first ? safeJson(first.function?.arguments ?? '') !== undefined : null,
            finishReason: j?.choices?.[0]?.finish_reason,
            toolCallInContentText: calls.length === 0 && /get_weather|"city"/.test(content),
            contentSample: content.slice(0, 160),
          },
        };
      },
    }),
  ),
  {
    name: 'stream_tools',
    stream: true,
    body: (model) => ({
      model,
      messages: [{ role: 'user', content: 'What is the weather in Chennai right now?' }],
      tools: [WEATHER_TOOL],
      tool_choice: 'required',
      max_tokens: 200,
      stream: true,
    }),
    judge: ({ status, body }) => {
      if (status !== 200) return { verdict: status < 500 ? 'rejected' : 'error', status, detail: errorText(body) };
      const s = streamText(parseSse(body) as any[]);
      chargeUsage(s.usage);
      const args = s.toolDeltas.map((d) => d.function?.arguments ?? '').join('');
      const first = s.toolDeltas[0];
      return {
        verdict: s.toolDeltas.length > 0 ? 'yes' : 'ignored',
        status,
        extra: {
          deltaChunks: s.toolDeltas.length,
          firstDeltaHasId: first ? first.id != null : null,
          firstDeltaHasName: first ? first.function?.name != null : null,
          firstDeltaArgs: first?.function?.arguments ?? null,
          assembledArgsValidJson: s.toolDeltas.length ? safeJson(args) !== undefined : null,
          finishReason: s.finish,
        },
      };
    },
  },
  ...([false, true] as const).map(
    (stream): ChatFeature => ({
      name: stream ? 'json_schema_stream' : 'json_schema',
      stream,
      body: (model) => ({
        model,
        // Deliberately no mention of JSON: tests whether the server enforces it.
        messages: [{ role: 'user', content: 'What is the capital of India?' }],
        response_format: {
          type: 'json_schema',
          json_schema: { name: 'capital', schema: CAPITAL_SCHEMA, strict: true },
        },
        max_tokens: 200,
        ...(stream ? { stream: true } : {}),
      }),
      judge: ({ status, body }) => {
        if (status !== 200) return { verdict: status < 500 ? 'rejected' : 'error', status, detail: errorText(body) };
        let content: string | undefined;
        if (stream) {
          const s = streamText(parseSse(body) as any[]);
          chargeUsage(s.usage);
          content = s.content;
        } else {
          const j = safeJson(body);
          chargeUsage(j?.usage);
          content = j?.choices?.[0]?.message?.content;
        }
        return { verdict: judgeJsonContent(content), status, extra: { sample: content?.slice(0, 160) } };
      },
    }),
  ),
  {
    name: 'json_object',
    stream: false,
    body: (model) => ({
      model,
      messages: [
        { role: 'system', content: 'Answer as a JSON object with keys "city" and "country".' },
        { role: 'user', content: 'What is the capital of India?' },
      ],
      response_format: { type: 'json_object' },
      max_tokens: 200,
    }),
    judge: ({ status, body }) => {
      if (status !== 200) return { verdict: status < 500 ? 'rejected' : 'error', status, detail: errorText(body) };
      const j = safeJson(body);
      chargeUsage(j?.usage);
      const content = j?.choices?.[0]?.message?.content;
      return { verdict: judgeJsonContent(content), status, extra: { sample: content?.slice(0, 160) } };
    },
  },
  {
    name: 'reasoning',
    stream: false,
    body: (model) => ({
      model,
      messages: [{ role: 'user', content: 'What is 17 * 23? Give only the final number.' }],
      max_tokens: 768,
    }),
    judge: ({ status, body }) => {
      if (status !== 200) return { verdict: status < 500 ? 'rejected' : 'error', status, detail: errorText(body) };
      const j = safeJson(body);
      chargeUsage(j?.usage);
      const msg = j?.choices?.[0]?.message ?? {};
      const content: string = msg.content ?? '';
      const where = msg.reasoning_content
        ? 'reasoning_content'
        : msg.reasoning
          ? 'reasoning'
          : /<think>/i.test(content)
            ? 'think-tags'
            : /<\/think>/i.test(content)
              ? 'think-tags-implicit'
              : 'none';
      return {
        verdict: where === 'none' ? 'no' : 'yes',
        status,
        extra: {
          where,
          correct: /391/.test(content.replace(/^[\s\S]*<\/think>/i, '')),
          reasoningTokens: j?.usage?.completion_tokens_details?.reasoning_tokens ?? null,
        },
      };
    },
  },
  {
    name: 'reasoning_effort',
    stream: false,
    body: (model) => ({
      model,
      messages: [{ role: 'user', content: 'Reply with: ok' }],
      reasoning_effort: 'low',
      max_tokens: 256,
    }),
    judge: ({ status, body }) => {
      if (status !== 200) return { verdict: status < 500 ? 'rejected' : 'error', status, detail: errorText(body) };
      chargeUsage(safeJson(body)?.usage);
      return { verdict: 'yes', status, detail: 'accepted (effect not measured)' };
    },
  },
  {
    name: 'vision',
    stream: false,
    body: (model) => ({
      model,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What single colour fills this image? Answer with one word.' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${solidPng(220, 20, 20)}` } },
          ],
        },
      ],
      max_tokens: 32,
    }),
    judge: ({ status, body }) => {
      if (status !== 200) return { verdict: status < 500 ? 'rejected' : 'error', status, detail: errorText(body) };
      const j = safeJson(body);
      chargeUsage(j?.usage);
      const content: string = j?.choices?.[0]?.message?.content ?? '';
      return {
        verdict: /red/i.test(content) ? 'yes' : 'no',
        status,
        extra: { sample: content.slice(0, 80) },
      };
    },
  },
];

// ---------------------------------------------------------------- task runner

type Task = { id: string; run: () => Promise<void> };

async function runPool(tasks: Task[]) {
  let i = 0;
  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (i < tasks.length) {
      const task = tasks[i++]!;
      try {
        await task.run();
      } catch (e) {
        console.error(`  ✗ ${task.id}: ${(e as Error).message}`);
      }
    }
  });
  await Promise.all(workers);
}

// ---------------------------------------------------------------- results

const results: {
  probedAt: string;
  baseURL: string;
  apiHost: string;
  keyless: boolean;
  modelList: { status?: number; ids: string[] | null; detail?: string; fixture?: string };
  chat: Record<string, Record<string, ProbeResult>>;
  embeddings: Record<string, ProbeResult>;
  languageLabs: Record<string, ProbeResult>;
  errors: Record<string, ProbeResult & { sdkMessage?: string }>;
  budget: { calls: number; totalTokens: number; maxCalls: number; maxTokens: number };
} = {
  probedAt: RECORDED_AT,
  baseURL: BASE,
  apiHost: HOST,
  keyless: KEYLESS,
  modelList: { ids: null },
  chat: {},
  embeddings: {},
  languageLabs: {},
  errors: {},
  budget: { calls: 0, totalTokens: 0, maxCalls: MAX_CALLS, maxTokens: MAX_TOKENS },
};

function log(scope: string, name: string, r: ProbeResult) {
  const mark = r.verdict === 'yes' ? '✓' : r.verdict === 'skipped' ? '·' : '✗';
  console.log(`  ${mark} ${scope.padEnd(36)} ${name.padEnd(20)} ${r.verdict}${r.detail ? ` — ${r.detail.slice(0, 90)}` : ''}`);
}

// ---------------------------------------------------------------- phases

async function probeErrors() {
  console.log('\n[errors] error-shape probes');
  const chatUrl = `${BASE}/chat/completions`;
  const chatBody = JSON.stringify({ model: 'Krutrim-2', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 });

  const cases: Array<{ name: string; url: string; init: RequestInit; needsKey?: boolean }> = [
    { name: 'missing_auth', url: chatUrl, init: { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: chatBody } },
    { name: 'bad_key_chat', url: chatUrl, init: { method: 'POST', headers: authHeaders('invalid-probe-key'), body: chatBody } },
    {
      name: 'bad_key_languagelabs',
      url: `${HOST}/api/v1/languagelabs/translation`,
      init: {
        method: 'POST',
        headers: authHeaders('invalid-probe-key'),
        body: JSON.stringify({ text: 'hi', src_language: 'eng_Latn', tgt_language: 'hin_Deva', model: 'krutrim-translate-v1.0' }),
      },
    },
    {
      name: 'unknown_model',
      needsKey: true,
      url: chatUrl,
      init: { method: 'POST', headers: authHeaders(), body: JSON.stringify({ model: 'no-such-model-probe', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 }) },
    },
    {
      name: 'malformed_body',
      needsKey: true,
      url: chatUrl,
      init: { method: 'POST', headers: authHeaders(), body: JSON.stringify({ model: 'Krutrim-2' }) },
    },
    {
      name: 'max_tokens_too_large',
      needsKey: true,
      url: chatUrl,
      init: { method: 'POST', headers: authHeaders(), body: JSON.stringify({ model: 'Krutrim-2', messages: [{ role: 'user', content: 'hi' }], max_tokens: 10_000_000 }) },
    },
  ];

  for (const c of cases) {
    if (c.needsKey && KEYLESS) {
      results.errors[c.name] = { verdict: 'skipped', detail: 'needs API key' };
      log('errors', c.name, results.errors[c.name]!);
      continue;
    }
    if (args['dry-run']) {
      console.log(`  (dry) errors/${c.name}`);
      continue;
    }
    const r = await send('errors', c.name, c.url, c.init);
    results.errors[c.name] = {
      verdict: r.status >= 400 ? 'yes' : 'no',
      status: r.status,
      detail: `${r.status} ${errorText(r.body)}`,
      fixture: r.path,
      ms: r.ms,
      extra: { contentType: r.fixture.response.headers['content-type'] },
    };
    log('errors', c.name, results.errors[c.name]!);
  }

  // What does a user of the SDK actually see for a bad key?
  if (!args['dry-run']) {
    const bad = createKrutrim({ apiKey: 'invalid-probe-key', baseURL: BASE, apiHost: HOST });
    try {
      callsMade++;
      await generateText({ model: bad('Krutrim-2'), prompt: 'hi', maxRetries: 0 });
    } catch (e) {
      const err = e as { message: string; statusCode?: number; isRetryable?: boolean };
      results.errors.sdk_bad_key = {
        verdict: 'yes',
        status: err.statusCode,
        sdkMessage: err.message,
        detail: err.message.split('\n')[0],
        extra: { isRetryable: err.isRetryable },
      };
      log('errors', 'sdk_bad_key', results.errors.sdk_bad_key);
    }
  }
}

async function probeModelList(): Promise<string[] | null> {
  console.log('\n[models] GET /v1/models');
  if (args['dry-run']) return null;
  const r = await send('models', 'list', `${BASE}/models`, { method: 'GET', headers: authHeaders() });
  const j = safeJson(r.body);
  const ids: string[] | null = Array.isArray(j?.data) ? j.data.map((m: any) => String(m.id)) : null;
  results.modelList = { status: r.status, ids, fixture: r.path, detail: ids ? `${ids.length} models` : errorText(r.body) };
  console.log(`  ${ids ? '✓' : '✗'} ${r.status} ${results.modelList.detail}`);
  return ids;
}

function chatModelsToProbe(listed: string[] | null): string[] {
  if (args.models) return args.models.split(',').map((s) => s.trim()).filter(Boolean);
  const declared = [...new Set(Object.values(KRUTRIM_CHAT_MODELS) as string[])];
  const extra = (listed ?? []).filter((id) => !declared.includes(id) && !/embed|tts|dhwani|vyakyarth|bhasantarit|whisper/i.test(id));
  return [...declared, ...extra];
}

async function probeChat(models: string[]) {
  const wanted = args.features ? new Set(args.features.split(',')) : null;
  const features = CHAT_FEATURES.filter((f) => !wanted || wanted.has(f.name));
  console.log(`\n[chat] ${models.length} models × ${features.length} features`);

  // Run `plain` first per model; skip the rest for models that do not exist.
  const tasks: Task[] = models.map((model) => ({
    id: model,
    run: async () => {
      results.chat[model] = {};
      const ordered = [...features].sort((a, b) => (a.name === 'plain' ? -1 : b.name === 'plain' ? 1 : 0));
      for (const f of ordered) {
        if (!budgetLeft()) {
          results.chat[model]![f.name] = { verdict: 'skipped', detail: 'budget exhausted' };
          continue;
        }
        const plain = results.chat[model]!.plain;
        if (f.name !== 'plain' && plain && plain.verdict !== 'yes' && plain.status && plain.status < 500) {
          results.chat[model]![f.name] = { verdict: 'skipped', detail: 'model unavailable (plain failed)' };
          continue;
        }
        if (args['dry-run']) {
          console.log(`  (dry) chat/${f.name}/${model}`);
          continue;
        }
        const r = await send(`chat/${f.name}`, model, `${BASE}/chat/completions`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify(f.body(model)),
        });
        const judged = f.judge({ status: r.status, body: r.body });
        results.chat[model]![f.name] = { ...judged, fixture: r.path, ms: r.ms };
        log(model, f.name, results.chat[model]![f.name]!);
      }
    },
  }));
  await runPool(tasks);
}

async function probeEmbeddings() {
  const models = [...new Set(Object.values(KRUTRIM_EMBEDDING_MODELS) as string[])];
  console.log(`\n[embeddings] ${models.length} models`);
  for (const model of models) {
    if (!budgetLeft() || args['dry-run']) continue;
    const r = await send('embeddings', model, `${BASE}/embeddings`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ model, input: ['नमस्ते दुनिया', 'hello world'] }),
    });
    const j = safeJson(r.body);
    chargeUsage(j?.usage);
    const first = j?.data?.[0]?.embedding;
    results.embeddings[model] =
      r.status === 200 && Array.isArray(first)
        ? { verdict: 'yes', status: r.status, fixture: r.path, ms: r.ms, extra: { dimensions: first.length, count: j.data.length, usage: j.usage ?? null } }
        : { verdict: r.status < 500 ? 'rejected' : 'error', status: r.status, fixture: r.path, detail: errorText(r.body) };
    log('embeddings', model, results.embeddings[model]!);
  }
}

async function probeLanguageLabs() {
  console.log('\n[language labs] via the SDK (records what the SDK sends)');
  if (args['dry-run']) return;
  let current = 'none';
  const exchanges: Array<{ fixture: WireFixture; ms: number }> = [];
  const krutrim = createKrutrim({
    apiKey: API_KEY,
    baseURL: BASE,
    apiHost: HOST,
    fetch: recordingFetch(
      (x) => {
        callsMade++;
        exchanges.push(x);
        writeFixture(`${FIXTURE_DIR}/languagelabs/${current}.json`, x.fixture);
      },
      () => ({ source: 'live', recordedAt: RECORDED_AT, feature: `languagelabs/${current}` }),
    ),
  });

  const run = async (name: string, fn: () => Promise<Record<string, unknown>>) => {
    if (!budgetLeft()) {
      results.languageLabs[name] = { verdict: 'skipped', detail: 'budget exhausted' };
      return;
    }
    current = name;
    const before = exchanges.length;
    try {
      const extra = await fn();
      const x = exchanges[before];
      results.languageLabs[name] = { verdict: 'yes', status: x?.fixture.response.status, ms: x?.ms, fixture: `${FIXTURE_DIR}/languagelabs/${name}.json`, extra };
    } catch (e) {
      const x = exchanges[before];
      results.languageLabs[name] = {
        verdict: x && x.fixture.response.status < 500 ? 'rejected' : 'error',
        status: x?.fixture.response.status,
        fixture: x ? `${FIXTURE_DIR}/languagelabs/${name}.json` : undefined,
        detail: (e as Error).message.split('\n')[0],
      };
    }
    log('languagelabs', name, results.languageLabs[name]!);
  };

  const hindi = 'भारत एक विशाल देश है जहाँ कई भाषाएँ बोली जाती हैं।';
  await run('translation', async () => {
    const r = await generateText({ model: krutrim.translation({ from: 'hi-IN', to: 'en-IN' }), prompt: hindi, maxRetries: 0 });
    return { output: r.text };
  });
  await run('language_detection', async () => {
    const r = await generateText({ model: krutrim.languageDetection(), prompt: hindi, maxRetries: 0 });
    return { output: r.text };
  });
  await run('sentiment', async () => {
    const r = await generateText({ model: krutrim.sentiment({ language: 'eng' }), prompt: 'I absolutely loved the food, but delivery was late.', maxRetries: 0 });
    return { output: r.text };
  });
  await run('summarization', async () => {
    const r = await generateText({
      model: krutrim.summarization({ language: 'eng', summarySize: 20 }),
      prompt:
        'India is the most populous country in the world. It has 22 scheduled languages and hundreds of dialects. ' +
        'Its economy is among the fastest growing, driven by services, manufacturing and agriculture.',
      maxRetries: 0,
    });
    return { output: r.text };
  });

  let audio: Uint8Array | undefined;
  await run('tts', async () => {
    const r = await experimental_generateSpeech({ model: krutrim.speech('hi-IN'), text: 'नमस्ते, आप कैसे हैं?', maxRetries: 0 });
    audio = r.audio.uint8Array;
    return { mediaType: r.audio.mediaType, bytes: audio.length };
  });
  if (audio) {
    await run('stt_roundtrip', async () => {
      const r = await experimental_transcribe({ model: krutrim.transcription('hi-IN'), audio: audio!, maxRetries: 0 });
      return { expected: 'नमस्ते, आप कैसे हैं?', output: r.text };
    });
  }
}

// ---------------------------------------------------------------- report

/**
 * Merge into an existing probe/capabilities.json so partial runs (keyless,
 * `--models`, `--features`) refine the matrix instead of erasing it.
 */
function mergeWithPrevious() {
  if (!existsSync('probe/capabilities.json')) return;
  const prev = JSON.parse(readFileSync('probe/capabilities.json', 'utf8')) as typeof results;
  if (prev.baseURL !== results.baseURL) return;
  for (const [model, row] of Object.entries(prev.chat ?? {})) {
    results.chat[model] = { ...row, ...results.chat[model] };
  }
  results.embeddings = { ...prev.embeddings, ...results.embeddings };
  results.languageLabs = { ...prev.languageLabs, ...results.languageLabs };
  results.errors = { ...prev.errors, ...results.errors };
  if (!results.modelList.status && prev.modelList) results.modelList = prev.modelList;
  results.keyless = results.keyless && prev.keyless;
}

function writeReport() {
  mkdirSync('probe', { recursive: true });
  mergeWithPrevious();
  results.budget.calls = callsMade;
  results.budget.totalTokens = tokensUsed;
  writeFileSync('probe/capabilities.json', `${JSON.stringify(results, null, 2)}\n`);

  const features = CHAT_FEATURES.map((f) => f.name);
  const cell = (r?: ProbeResult) =>
    !r ? '' : ({ yes: '✅', no: '❌', rejected: '⛔', ignored: '🙈', error: '💥', skipped: '·' } as const)[r.verdict];
  const lines: string[] = [];
  lines.push('# Krutrim Cloud — measured capability report', '');
  lines.push(`Probed **${RECORDED_AT}** against \`${BASE}\` (${KEYLESS ? 'keyless: error probes only' : 'authenticated'}).`);
  lines.push(`Budget used: ${callsMade} calls, ${tokensUsed} tokens reported by the API.`, '');
  lines.push('Legend: ✅ works · ❌ answered but wrong/empty · 🙈 accepted but ignored · ⛔ rejected (4xx) · 💥 server error (5xx) · · skipped', '');

  if (Object.keys(results.chat).length) {
    lines.push('## Chat models', '', `| model | ${features.join(' | ')} |`, `|---|${features.map(() => '---').join('|')}|`);
    for (const [model, row] of Object.entries(results.chat)) {
      lines.push(`| \`${model}\` | ${features.map((f) => cell(row[f])).join(' | ')} |`);
    }
    lines.push('');
  }

  lines.push('## Measured vs documented', '');
  const notes: string[] = [];
  if (results.modelList.ids) {
    const declared = [...new Set(Object.values(KRUTRIM_CHAT_MODELS) as string[])];
    const missing = declared.filter((id) => !results.modelList.ids!.includes(id));
    if (missing.length) notes.push(`IDs in \`src/models.ts\` that \`/v1/models\` does not list: ${missing.map((m) => `\`${m}\``).join(', ')}.`);
  } else if (results.modelList.status) {
    notes.push(`\`GET /v1/models\` returned ${results.modelList.status}: ${results.modelList.detail}. The model list cannot be discovered from the API.`);
  }
  for (const [model, row] of Object.entries(results.chat)) {
    const where = row.reasoning?.extra?.where;
    if (row.plain?.extra?.thinkTagsInContent || where === 'think-tags' || where === 'think-tags-implicit')
      notes.push(
        `\`${model}\` returns reasoning inline in \`content\`${where === 'think-tags-implicit' ? ' ending with `</think>` but with no opening tag' : ' as `<think>…</think>`'}, not in a reasoning field.`,
      );
    if (row.stream?.verdict === 'yes' && row.stream.extra?.usageWithoutStreamOptions === false)
      notes.push(`\`${model}\` sends no usage in streams unless \`stream_options.include_usage\` is set (with it: ${row.stream_usage?.verdict ?? 'not probed'}).`);
    if (row.json_schema?.verdict === 'ignored') notes.push(`\`${model}\` accepts \`json_schema\` but does not enforce it.`);
    if (row.tools?.extra?.toolCallInContentText) notes.push(`\`${model}\` wrote the tool call as text in \`content\` instead of \`tool_calls\`.`);
  }
  for (const [name, r] of Object.entries(results.errors)) {
    if (name === 'sdk_bad_key') {
      const firstLine = r.sdkMessage?.split(/\r?\n/)[0];
      notes.push(`With an invalid key, the SDK's error message is: ${firstLine ? `"${firstLine}"` : '**empty**'} (HTTP ${r.status}).`);
      continue;
    }
    if (r.detail) notes.push(`Error \`${name}\`: ${r.detail}${r.extra?.contentType ? ` (content-type \`${r.extra.contentType}\`)` : ''}.`);
  }
  lines.push(...(notes.length ? notes.map((n) => `- ${n}`) : ['- Nothing beyond the matrix.']), '');

  if (Object.keys(results.embeddings).length || Object.keys(results.languageLabs).length) {
    lines.push('## Embeddings and Language Labs', '', '| endpoint | verdict | detail |', '|---|---|---|');
    for (const [k, r] of Object.entries({ ...results.embeddings, ...results.languageLabs })) {
      lines.push(`| ${k} | ${cell(r)} | ${(r.detail ?? JSON.stringify(r.extra ?? {})).replace(/\|/g, '\\|').slice(0, 160)} |`);
    }
    lines.push('');
  }

  writeFileSync('probe/REPORT.md', `${lines.join('\n')}\n`);
}

// ---------------------------------------------------------------- main

await probeErrors();
if (!KEYLESS) {
  const listed = await probeModelList();
  await probeChat(chatModelsToProbe(listed));
  await probeEmbeddings();
  await probeLanguageLabs();
}
if (!args['dry-run']) {
  writeReport();
  console.log(`\nWrote probe/capabilities.json and probe/REPORT.md — ${callsMade} calls, ${tokensUsed} tokens.`);
  console.log('Next: npm run gen:capabilities');
}
