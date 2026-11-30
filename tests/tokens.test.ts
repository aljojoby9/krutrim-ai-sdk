import { describe, expect, it, vi } from 'vitest';
import { countByScript, estimateInputCostINR, estimateTokens } from '../src/tokens';

// Fictional profile: exercises the arithmetic, not a claim about real rates.
vi.mock('../src/token-profile.generated', () => ({
  TOKEN_PROFILE: {
    measuredAt: '2026-11-30T00:00:00.000Z',
    corpus: 'test',
    models: {
      'profiled-model': { overhead: 10, perChar: { Latin: 0.25, Devanagari: 1 } },
    },
  },
}));

describe('countByScript', () => {
  it('attributes spaces and punctuation to the surrounding script', () => {
    expect(countByScript('नमस्ते, world!')).toEqual({ Devanagari: 8, Latin: 6 });
  });

  it('separates Indic scripts', () => {
    expect(countByScript('தமிழ் বাংলা')).toEqual({ Tamil: 6, Bengali: 5 });
  });

  it('puts text with no letters under Other', () => {
    expect(countByScript('123 ...')).toEqual({ Other: 7 });
  });
});

describe('estimateTokens', () => {
  it('applies measured per-script rates plus overhead', () => {
    const e = estimateTokens('नमस्ते abcd', { model: 'profiled-model' });
    // Devanagari 7 chars (incl. trailing space) × 1 + Latin 4 × 0.25 + 10 overhead
    expect(e.tokens).toBe(18);
    expect(e.unmeasuredScripts).toEqual([]);
  });

  it('refuses to guess for an unmeasured script', () => {
    const e = estimateTokens('தமிழ்', { model: 'profiled-model' });
    expect(e.tokens).toBeUndefined();
    expect(e.unmeasuredScripts).toEqual(['Tamil']);
  });

  it('refuses to guess for an unmeasured model', () => {
    const e = estimateTokens('hello', { model: 'never-measured' });
    expect(e.tokens).toBeUndefined();
    expect(e.unmeasuredScripts).toEqual(['Latin']);
  });

  it('converts to INR with a caller-supplied price', () => {
    const e = estimateInputCostINR('abcd'.repeat(10), {
      model: 'profiled-model',
      inputPricePerMillionTokensINR: 50,
    });
    expect(e.tokens).toBe(20);
    expect(e.inr).toBeCloseTo(0.001);
  });
});
