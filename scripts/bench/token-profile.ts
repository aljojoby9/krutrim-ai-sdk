/**
 * Measure prompt-token cost per script from real `usage.prompt_tokens`.
 *
 * For each FLORES-200 language, sends sentences from `dev` (fit) and
 * `devtest` (held out) with max_tokens=1, fits tokens ≈ overhead + perChar ×
 * chars per script, and reports held-out error and the "token tax" relative
 * to the same sentences in English.
 *
 *   npm run bench:tokens -- --models Krutrim-2 --fit 15 --eval 10
 *
 * Writes bench/token-profile.json and src/token-profile.generated.ts.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { countByScript, KRUTRIM_DEFAULT_BASE_URL, type Script } from 'krutrim-ai-sdk';
import { FLORES_LANGS, flores, pool, requireKey, type FloresLang } from './data.ts';

const { values: args } = parseArgs({
  options: {
    models: { type: 'string', default: 'Krutrim-2' },
    langs: { type: 'string', default: Object.keys(FLORES_LANGS).join(',') },
    fit: { type: 'string', default: '15' },
    eval: { type: 'string', default: '10' },
    concurrency: { type: 'string', default: '4' },
  },
});

const KEY = requireKey();
const models = args.models!.split(',');
const langs = args.langs!.split(',') as FloresLang[];
const N_FIT = Number(args.fit);
const N_EVAL = Number(args.eval);

async function promptTokens(model: string, text: string): Promise<number> {
  const res = await fetch(`${KRUTRIM_DEFAULT_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: text }], max_tokens: 1 }),
  });
  const body = (await res.json()) as { usage?: { prompt_tokens?: number } };
  const n = body.usage?.prompt_tokens;
  if (!res.ok || n == null) throw new Error(`${res.status}: no usage.prompt_tokens (${JSON.stringify(body).slice(0, 200)})`);
  return n;
}

function fit(points: Array<{ x: number; y: number }>) {
  const n = points.length;
  const mx = points.reduce((s, p) => s + p.x, 0) / n;
  const my = points.reduce((s, p) => s + p.y, 0) / n;
  const sxx = points.reduce((s, p) => s + (p.x - mx) ** 2, 0);
  const sxy = points.reduce((s, p) => s + (p.x - mx) * (p.y - my), 0);
  const slope = sxy / sxx;
  return { slope, intercept: my - slope * mx };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};

const report: Record<string, unknown> = {};
const profile: { measuredAt: string; corpus: string; models: Record<string, unknown> } = {
  measuredAt: new Date().toISOString(),
  corpus: `FLORES-200 dev (fit, n=${N_FIT}) / devtest (held out, n=${N_EVAL})`,
  models: {},
};

for (const model of models) {
  console.log(`\n[${model}]`);
  const perLang: Record<string, { script: Script; fitPts: Array<{ x: number; y: number }>; evalPts: Array<{ x: number; y: number }> }> = {};

  for (const lang of langs) {
    const script = FLORES_LANGS[lang] as Script;
    const dev = (await flores(lang, 'dev')).slice(0, N_FIT);
    const test = (await flores(lang, 'devtest')).slice(0, N_EVAL);
    const measure = (texts: string[]) =>
      pool(texts, Number(args.concurrency), async (t) => ({ x: countByScript(t)[script] ?? [...t].length, y: await promptTokens(model, t) }));
    perLang[lang] = { script, fitPts: await measure(dev), evalPts: await measure(test) };
    console.log(`  ${lang}: measured ${dev.length + test.length} sentences`);
  }

  const fits = Object.fromEntries(Object.entries(perLang).map(([lang, d]) => [lang, fit(d.fitPts)]));
  const overhead = median(Object.values(fits).map((f) => f.intercept));

  // Re-fit slope through the shared overhead, pooling languages of a script.
  const perChar: Partial<Record<Script, number>> = {};
  const heldOutMape: Partial<Record<Script, number>> = {};
  const scripts = [...new Set(Object.values(perLang).map((d) => d.script))];
  for (const script of scripts) {
    const pts = Object.values(perLang).filter((d) => d.script === script).flatMap((d) => d.fitPts);
    perChar[script] = pts.reduce((s, p) => s + (p.y - overhead) * p.x, 0) / pts.reduce((s, p) => s + p.x * p.x, 0);
    const evalPts = Object.values(perLang).filter((d) => d.script === script).flatMap((d) => d.evalPts);
    heldOutMape[script] =
      (100 * evalPts.reduce((s, p) => s + Math.abs(overhead + perChar[script]! * p.x - p.y) / p.y, 0)) / evalPts.length;
  }

  // Token tax: same devtest sentences, content tokens vs English.
  const eng = perLang.eng_Latn?.evalPts;
  const tax: Record<string, number> = {};
  if (eng) {
    for (const [lang, d] of Object.entries(perLang)) {
      const ratios = d.evalPts.map((p, i) => (p.y - overhead) / Math.max(1, eng[i]!.y - overhead));
      tax[lang] = Number(median(ratios).toFixed(2));
    }
  }

  profile.models[model] = {
    overhead: Number(overhead.toFixed(2)),
    perChar: Object.fromEntries(Object.entries(perChar).map(([k, v]) => [k, Number(v!.toFixed(4))])),
    heldOutMape: Object.fromEntries(Object.entries(heldOutMape).map(([k, v]) => [k, Number(v!.toFixed(1))])),
  };
  report[model] = { ...(profile.models[model] as object), tokenTaxVsEnglish: tax, raw: perLang };
  console.log(`  overhead ${overhead.toFixed(1)} tokens; token tax vs English: ${JSON.stringify(tax)}`);
}

mkdirSync('bench', { recursive: true });
writeFileSync('bench/token-profile.json', `${JSON.stringify({ ...profile, report }, null, 2)}\n`);
writeFileSync(
  'src/token-profile.generated.ts',
  `// GENERATED by scripts/bench/token-profile.ts from real usage.prompt_tokens.
// Do not edit by hand — run \`npm run bench:tokens\`.
import type { TokenProfile } from './tokens';

export const TOKEN_PROFILE: TokenProfile = ${JSON.stringify(profile, null, 2)};
`,
);
console.log('\nWrote bench/token-profile.json and src/token-profile.generated.ts');
