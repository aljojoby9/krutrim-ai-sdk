const OPEN = '<think>';
const CLOSE = '</think>';

export type ThinkSegment = { kind: 'text' | 'reasoning'; text: string };

/** Length of the longest suffix of `s` that is a proper prefix of `tag`. */
function partialTagSuffix(s: string, tag: string): number {
  const max = Math.min(s.length, tag.length - 1);
  for (let n = max; n > 0; n--) {
    if (tag.startsWith(s.slice(s.length - n))) return n;
  }
  return 0;
}

/**
 * Incrementally splits a text stream that carries reasoning inline as
 * `<think>…</think>` into reasoning and text segments.
 *
 * Chunk boundaries may fall anywhere, including inside a tag. With
 * `startInReasoning`, text before the first `</think>` is reasoning — the
 * shape models produce when the chat template already opened the tag.
 */
export class ThinkTagSplitter {
  private mode: 'text' | 'reasoning';
  private buffer = '';
  private sawClose = false;

  constructor({ startInReasoning = false }: { startInReasoning?: boolean } = {}) {
    this.mode = startInReasoning ? 'reasoning' : 'text';
  }

  push(delta: string): ThinkSegment[] {
    this.buffer += delta;
    const out: ThinkSegment[] = [];

    for (;;) {
      const tag = this.mode === 'text' ? OPEN : CLOSE;
      const idx = this.buffer.indexOf(tag);
      if (idx === -1) {
        const keep = partialTagSuffix(this.buffer, tag);
        const emit = this.buffer.slice(0, this.buffer.length - keep);
        if (emit) out.push({ kind: this.mode, text: emit });
        this.buffer = this.buffer.slice(this.buffer.length - keep);
        return out;
      }
      const before = this.buffer.slice(0, idx);
      if (before) out.push({ kind: this.mode, text: before });
      this.buffer = this.buffer.slice(idx + tag.length);
      if (this.mode === 'reasoning') this.sawClose = true;
      this.mode = this.mode === 'text' ? 'reasoning' : 'text';
    }
  }

  /** Emit whatever is buffered at end of stream. */
  flush(): ThinkSegment[] {
    const rest = this.buffer;
    this.buffer = '';
    return rest ? [{ kind: this.mode, text: rest }] : [];
  }

  /** Whether a closing tag has been seen (useful for diagnostics). */
  get closed(): boolean {
    return this.sawClose;
  }
}

/** Split a complete string in one go. Adjacent same-kind segments are merged. */
export function splitThinkTags(
  text: string,
  options?: { startInReasoning?: boolean },
): { reasoning: string; text: string } {
  const splitter = new ThinkTagSplitter(options);
  const segments = [...splitter.push(text), ...splitter.flush()];
  let reasoning = '';
  let out = '';
  for (const s of segments) {
    if (s.kind === 'reasoning') reasoning += s.text;
    else out += s.text;
  }
  return { reasoning: reasoning.trim(), text: out.replace(/^\s+/, '') };
}
