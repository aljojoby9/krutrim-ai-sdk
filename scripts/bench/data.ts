/**
 * Public evaluation data, downloaded on first use into .cache/ (gitignored).
 *
 * - FLORES-200 (CC BY-SA 4.0), Meta AI: parallel sentences in 200 languages.
 *   https://github.com/facebookresearch/flores/tree/main/flores200
 * - Aksharantar (CC BY 4.0), AI4Bharat: romanised ↔ native word pairs.
 *   https://huggingface.co/datasets/ai4bharat/Aksharantar
 */
import { execFileSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const CACHE = '.cache/bench';

async function download(url: string, dest: string) {
  if (existsSync(dest) && statSync(dest).size > 0) return;
  mkdirSync(CACHE, { recursive: true });
  console.log(`Downloading ${url}`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`Download failed (${res.status}) for ${url}. Download it manually to ${dest}.`);
  }
  await pipeline(Readable.fromWeb(res.body as never), createWriteStream(dest));
}

function extract(archive: string, into: string) {
  mkdirSync(into, { recursive: true });
  try {
    execFileSync('tar', ['-xf', archive, '-C', into], { stdio: 'ignore' });
  } catch {
    execFileSync('unzip', ['-o', '-q', archive, '-d', into], { stdio: 'ignore' });
  }
}

function findFile(dir: string, name: string): string | undefined {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      const hit = findFile(p, name);
      if (hit) return hit;
    } else if (entry === name) return p;
  }
  return undefined;
}

export const FLORES_LANGS = {
  eng_Latn: 'Latin',
  hin_Deva: 'Devanagari',
  mar_Deva: 'Devanagari',
  ben_Beng: 'Bengali',
  pan_Guru: 'Gurmukhi',
  guj_Gujr: 'Gujarati',
  ory_Orya: 'Oriya',
  tam_Taml: 'Tamil',
  tel_Telu: 'Telugu',
  kan_Knda: 'Kannada',
  mal_Mlym: 'Malayalam',
  urd_Arab: 'Arabic',
} as const;

export type FloresLang = keyof typeof FLORES_LANGS;

/** Sentences of one FLORES-200 split, line-aligned across languages. */
export async function flores(lang: FloresLang, split: 'dev' | 'devtest'): Promise<string[]> {
  const archive = join(CACHE, 'flores200_dataset.tar.gz');
  const dir = join(CACHE, 'flores200');
  await download('https://dl.fbaipublicfiles.com/nllb/flores200_dataset.tar.gz', archive);
  if (!existsSync(dir)) extract(archive, dir);
  const file = findFile(dir, `${lang}.${split}`);
  if (!file) throw new Error(`FLORES file ${lang}.${split} not found under ${dir}`);
  return readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '');
}

/** Aksharantar test pairs: romanised input → native-script reference. */
export async function aksharantar(lang: string): Promise<Array<{ roman: string; native: string }>> {
  const archive = join(CACHE, `aksharantar-${lang}.zip`);
  const dir = join(CACHE, `aksharantar-${lang}`);
  await download(`https://huggingface.co/datasets/ai4bharat/Aksharantar/resolve/main/${lang}.zip`, archive);
  if (!existsSync(dir)) extract(archive, dir);
  const file = findFile(dir, `${lang}_test.json`);
  if (!file) throw new Error(`${lang}_test.json not found in ${archive}`);
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, string>)
    .map((r) => ({ roman: r['english word']!, native: r['native word']! }))
    .filter((r) => r.roman && r.native);
}

/** Deterministic sample: every k-th item, so runs are reproducible. */
export function sample<T>(items: T[], n: number): T[] {
  if (items.length <= n) return items;
  const step = items.length / n;
  return Array.from({ length: n }, (_, i) => items[Math.floor(i * step)]!);
}

export async function pool<T, R>(items: T[], concurrency: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!, i);
      }
    }),
  );
  return out;
}

export function requireKey(): string {
  const key = process.env.KRUTRIM_API_KEY?.trim() || process.env.KRUTRIM_CLOUD_API_KEY?.trim();
  if (!key) {
    console.error('Set KRUTRIM_API_KEY (or KRUTRIM_CLOUD_API_KEY) in .env or the environment.');
    process.exit(1);
  }
  return key;
}
