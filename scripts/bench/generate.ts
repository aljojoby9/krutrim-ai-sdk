/**
 * Produce system outputs for the Indic quality benchmarks. Scoring is done
 * separately by scripts/bench/score.py with sacrebleu and jiwer, so this
 * script never grades its own work.
 *
 *   npm run bench:generate -- --task translation     [--n 50]
 *   npm run bench:generate -- --task transliteration [--n 100]
 *   npm run bench:generate -- --task stt --manifest path/to/manifest.jsonl
 *   npm run bench:generate -- --task stt-roundtrip   [--n 20]
 *
 * Outputs land in bench/out/<task>/ as JSONL rows {id, src, ref, hyp}.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { experimental_generateSpeech, experimental_transcribe, generateText } from 'ai';
import { createKrutrim } from 'krutrim-ai-sdk';
import { aksharantar, flores, pool, requireKey, sample, type FloresLang } from './data.ts';

const { values: args } = parseArgs({
  options: {
    task: { type: 'string' },
    n: { type: 'string' },
    pairs: { type: 'string', default: 'eng_Latn-hin_Deva,hin_Deva-eng_Latn,eng_Latn-tam_Taml,tam_Taml-eng_Latn,eng_Latn-ben_Beng,ben_Beng-eng_Latn' },
    langs: { type: 'string', default: 'hin,tam,ben' },
    'chat-model': { type: 'string', default: 'Krutrim-2' },
    manifest: { type: 'string' },
    concurrency: { type: 'string', default: '4' },
  },
});

requireKey();
const krutrim = createKrutrim();
const C = Number(args.concurrency);

type Row = { id: string; src: string; ref: string; hyp: string; error?: string };

function writeRows(path: string, rows: Row[], meta: Record<string, unknown>) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(path.replace(/\.jsonl$/, '.meta.json'), `${JSON.stringify({ generatedAt: new Date().toISOString(), ...meta }, null, 2)}\n`);
  const errors = rows.filter((r) => r.error).length;
  console.log(`  wrote ${path} (${rows.length} rows${errors ? `, ${errors} errors` : ''})`);
}

async function attempt(fn: () => Promise<string>): Promise<{ hyp: string; error?: string }> {
  try {
    return { hyp: (await fn()).trim() };
  } catch (e) {
    return { hyp: '', error: (e as Error).message.split('\n')[0] };
  }
}

const BCP47: Record<string, string> = {
  eng_Latn: 'en-IN', hin_Deva: 'hi-IN', tam_Taml: 'ta-IN', ben_Beng: 'bn-IN', tel_Telu: 'te-IN',
  kan_Knda: 'kn-IN', mal_Mlym: 'ml-IN', mar_Deva: 'mr-IN', guj_Gujr: 'gu-IN', pan_Guru: 'pa-IN', ory_Orya: 'or-IN',
};
const LANG_NAME: Record<string, string> = {
  eng_Latn: 'English', hin_Deva: 'Hindi', tam_Taml: 'Tamil', ben_Beng: 'Bengali', tel_Telu: 'Telugu',
  kan_Knda: 'Kannada', mal_Mlym: 'Malayalam', mar_Deva: 'Marathi', guj_Gujr: 'Gujarati', pan_Guru: 'Punjabi', ory_Orya: 'Odia',
};

async function translation() {
  const n = Number(args.n ?? 50);
  for (const pair of args.pairs!.split(',')) {
    const [src, tgt] = pair.split('-') as [FloresLang, FloresLang];
    const srcLines = sample(await flores(src, 'devtest'), n);
    const tgtAll = await flores(tgt, 'devtest');
    const srcAll = await flores(src, 'devtest');
    const refs = srcLines.map((s) => tgtAll[srcAll.indexOf(s)]!);
    console.log(`\n[translation ${pair}] ${srcLines.length} sentences`);

    const bhashik = await pool(srcLines, C, async (s, i) => ({
      id: String(i), src: s, ref: refs[i]!,
      ...(await attempt(async () =>
        (await generateText({ model: krutrim.translation({ from: BCP47[src]!, to: BCP47[tgt]! }), prompt: s, maxRetries: 2 })).text)),
    }));
    writeRows(`bench/out/translation/bhashik/${pair}.jsonl`, bhashik, { system: 'krutrim.translation (Bhashik)', pair, corpus: 'FLORES-200 devtest' });

    const chatModel = args['chat-model']!;
    const chat = await pool(srcLines, C, async (s, i) => ({
      id: String(i), src: s, ref: refs[i]!,
      ...(await attempt(async () =>
        (await generateText({
          model: krutrim(chatModel),
          system: `Translate the user's ${LANG_NAME[src]} text into ${LANG_NAME[tgt]}. Output only the translation.`,
          prompt: s,
          temperature: 0,
          maxRetries: 2,
        })).text)),
    }));
    writeRows(`bench/out/translation/chat-${chatModel}/${pair}.jsonl`, chat, { system: `chat ${chatModel}`, pair, corpus: 'FLORES-200 devtest' });
  }
}

async function transliteration() {
  const n = Number(args.n ?? 100);
  for (const lang of args.langs!.split(',')) {
    const pairs = sample(await aksharantar(lang), n);
    const bcp = { hin: 'hi-IN', tam: 'ta-IN', ben: 'bn-IN', tel: 'te-IN', kan: 'kn-IN', mal: 'ml-IN', mar: 'mr-IN', guj: 'gu-IN', pan: 'pa-IN', ori: 'or-IN' }[lang] ?? lang;
    console.log(`\n[transliteration ${lang}] ${pairs.length} words`);
    const rows = await pool(pairs, C, async (p, i) => ({
      id: String(i), src: p.roman, ref: p.native,
      ...(await attempt(async () =>
        (await generateText({ model: krutrim.transliterate({ to: bcp, from: 'en-IN' }), prompt: p.roman, maxRetries: 2 })).text)),
    }));
    writeRows(`bench/out/transliteration/${lang}.jsonl`, rows, { system: 'krutrim.transliterate (chat-backed)', lang, corpus: 'Aksharantar test' });
  }
}

async function stt() {
  if (!args.manifest) {
    console.error('--manifest is required: JSONL rows {"audio": "path.wav", "text": "reference", "lang": "hi-IN"}');
    process.exit(1);
  }
  const items = readFileSync(args.manifest, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as { audio: string; text: string; lang: string });
  const rows = await pool(items, C, async (it, i) => ({
    id: String(i), src: it.audio, ref: it.text,
    ...(await attempt(async () =>
      (await experimental_transcribe({ model: krutrim.transcription(it.lang), audio: readFileSync(it.audio), maxRetries: 2 })).text)),
  }));
  writeRows('bench/out/stt/manifest.jsonl', rows, { system: 'krutrim.transcription (Dhwani)', manifest: args.manifest });
}

/** TTS → STT on FLORES Hindi. A self-consistency check, not an STT benchmark. */
async function sttRoundtrip() {
  const n = Number(args.n ?? 20);
  const lines = sample(await flores('hin_Deva', 'devtest'), n);
  const rows = await pool(lines, Math.min(C, 2), async (text, i) => ({
    id: String(i), src: 'tts', ref: text,
    ...(await attempt(async () => {
      const speech = await experimental_generateSpeech({ model: krutrim.speech('hi-IN'), text, maxRetries: 2 });
      return (await experimental_transcribe({ model: krutrim.transcription('hi-IN'), audio: speech.audio.uint8Array, maxRetries: 2 })).text;
    })),
  }));
  writeRows('bench/out/stt/roundtrip-hin.jsonl', rows, { system: 'krutrim.speech → krutrim.transcription', note: 'self-consistency, not ground-truth audio' });
}

const tasks: Record<string, () => Promise<void>> = { translation, transliteration, stt, 'stt-roundtrip': sttRoundtrip };
const run = tasks[args.task ?? ''];
if (!run) {
  console.error(`--task must be one of: ${Object.keys(tasks).join(', ')}`);
  process.exit(1);
}
await run();
console.log('\nNext: python scripts/bench/score.py');
