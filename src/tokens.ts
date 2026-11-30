import { TOKEN_PROFILE } from './token-profile.generated';
import { resolveModelId } from './models';

/** Writing systems the estimator distinguishes. */
export type Script =
  | 'Latin'
  | 'Devanagari'
  | 'Bengali'
  | 'Gurmukhi'
  | 'Gujarati'
  | 'Oriya'
  | 'Tamil'
  | 'Telugu'
  | 'Kannada'
  | 'Malayalam'
  | 'Arabic'
  | 'Other';

export type TokenProfile = {
  /** ISO time of the measurement run, or `null` if none has run. */
  measuredAt: string | null;
  /** Source of the measurement text (e.g. "FLORES-200 dev"). */
  corpus: string | null;
  models: Record<
    string,
    {
      /** Linear fit per script: tokens ≈ perChar × characters. */
      perChar: Partial<Record<Script, number>>;
      /** Fixed chat-template overhead per request, in tokens. */
      overhead: number;
      /** Mean absolute % error of the fit on held-out sentences. */
      heldOutMape?: Partial<Record<Script, number>>;
    }
  >;
};

const RANGES: Array<[Script, number, number]> = [
  ['Devanagari', 0x0900, 0x097f],
  ['Bengali', 0x0980, 0x09ff],
  ['Gurmukhi', 0x0a00, 0x0a7f],
  ['Gujarati', 0x0a80, 0x0aff],
  ['Oriya', 0x0b00, 0x0b7f],
  ['Tamil', 0x0b80, 0x0bff],
  ['Telugu', 0x0c00, 0x0c7f],
  ['Kannada', 0x0c80, 0x0cff],
  ['Malayalam', 0x0d00, 0x0d7f],
  ['Arabic', 0x0600, 0x06ff],
];

function scriptOf(cp: number): Script | null {
  if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || (cp >= 0xc0 && cp <= 0x24f)) {
    return 'Latin';
  }
  for (const [name, lo, hi] of RANGES) if (cp >= lo && cp <= hi) return name;
  return null; // digits, punctuation, spaces: attributed to the surrounding script
}

/**
 * Count characters per script. Neutral characters (spaces, digits,
 * punctuation, ZWJ/ZWNJ) are attributed to the preceding script.
 */
export function countByScript(text: string): Partial<Record<Script, number>> {
  const counts: Partial<Record<Script, number>> = {};
  const add = (s: Script, n: number) => {
    counts[s] = (counts[s] ?? 0) + n;
  };
  let current: Script | null = null;
  let leadingNeutral = 0;
  for (const ch of text) {
    const s = scriptOf(ch.codePointAt(0)!);
    if (s == null) {
      if (current) add(current, 1);
      else leadingNeutral++;
      continue;
    }
    if (leadingNeutral) {
      add(s, leadingNeutral);
      leadingNeutral = 0;
    }
    current = s;
    add(s, 1);
  }
  if (leadingNeutral) add('Other', leadingNeutral);
  return counts;
}

export type TokenEstimate = {
  /** Estimated prompt tokens, or `undefined` when no measurement covers the text. */
  tokens: number | undefined;
  /** Characters per script found in the text. */
  scripts: Partial<Record<Script, number>>;
  /** Scripts in the text with no measured rate for this model. */
  unmeasuredScripts: Script[];
  /** The model whose measured profile was used. */
  model: string;
  measuredAt: string | null;
};

/**
 * Estimate how many prompt tokens `text` costs on a Krutrim model, using
 * per-script rates measured from real `usage.prompt_tokens` (see
 * `scripts/bench/token-profile.ts`). Indic scripts usually cost several
 * times more tokens than English for the same meaning; this makes that
 * visible before you send a request.
 *
 * Returns `tokens: undefined` rather than guessing when the model or a
 * script in the text was never measured.
 */
export function estimateTokens(
  text: string,
  { model = 'Krutrim-2', includeOverhead = true }: { model?: string; includeOverhead?: boolean } = {},
): TokenEstimate {
  const resolved = resolveModelId(model);
  const profile = TOKEN_PROFILE.models[resolved] ?? TOKEN_PROFILE.models[model];
  const scripts = countByScript(text);
  const present = Object.keys(scripts) as Script[];
  const unmeasured = present.filter((s) => profile?.perChar[s] == null);

  let tokens: number | undefined;
  if (profile && unmeasured.length === 0) {
    tokens = present.reduce((sum, s) => sum + scripts[s]! * profile.perChar[s]!, 0);
    if (includeOverhead) tokens += profile.overhead;
    tokens = Math.ceil(tokens);
  }

  return {
    tokens,
    scripts,
    unmeasuredScripts: profile ? unmeasured : present,
    model: resolved,
    measuredAt: TOKEN_PROFILE.measuredAt,
  };
}

/**
 * Estimate the INR cost of sending `text` as a prompt.
 *
 * Krutrim prices change and vary by account, so you pass the current input
 * price from your console; nothing is hard-coded.
 */
export function estimateInputCostINR(
  text: string,
  {
    model = 'Krutrim-2',
    inputPricePerMillionTokensINR,
  }: { model?: string; inputPricePerMillionTokensINR: number },
): (TokenEstimate & { inr: number | undefined }) {
  const estimate = estimateTokens(text, { model });
  return {
    ...estimate,
    inr:
      estimate.tokens == null
        ? undefined
        : (estimate.tokens * inputPricePerMillionTokensINR) / 1_000_000,
  };
}

/** The bundled measured token profile. */
export const MEASURED_TOKEN_PROFILE: TokenProfile = TOKEN_PROFILE;
