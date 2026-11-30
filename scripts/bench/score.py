"""Score benchmark outputs with standard external tools.

    pip install -r scripts/bench/requirements.txt
    python scripts/bench/score.py            # scores bench/out/** -> bench/RESULTS.md
    python scripts/bench/score.py --self-check

Translation: chrF++ (primary) and spBLEU via sacrebleu (corpus level, signatures recorded).
Transliteration: top-1 exact-match accuracy and character error rate via jiwer.
STT: WER and CER via jiwer.

Rows whose request failed are scored as empty hypotheses (they count against
the system) and the failure count is reported.
"""
from __future__ import annotations

import argparse
import json
import sys
import unicodedata
from pathlib import Path

import jiwer
import sacrebleu
from sacrebleu.metrics import BLEU, CHRF

ROOT = Path("bench")
OUT = ROOT / "out"


def nfc(s: str) -> str:
    return unicodedata.normalize("NFC", s.strip())


def load(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def meta(path: Path) -> dict:
    m = path.with_suffix("").with_suffix(".meta.json")
    return json.loads(m.read_text(encoding="utf-8")) if m.exists() else {}


def score_translation(rows: list[dict], bleu_tokenize: str = "flores200") -> dict:
    hyps = [nfc(r["hyp"]) for r in rows]
    refs = [nfc(r["ref"]) for r in rows]
    chrf = CHRF(word_order=2)
    bleu = BLEU(tokenize=bleu_tokenize)
    c = chrf.corpus_score(hyps, [refs])
    b = bleu.corpus_score(hyps, [refs])
    return {
        "n": len(rows),
        "failed": sum(1 for r in rows if r.get("error")),
        "chrF++": round(c.score, 2),
        "BLEU": round(b.score, 2),
        "chrf_signature": str(chrf.get_signature()),
        "bleu_signature": str(bleu.get_signature()),
    }


def cer(refs: list[str], hyps: list[str]) -> float:
    # jiwer cannot score empty references; FLORES/Aksharantar have none.
    return jiwer.cer(refs, [h if h else " " for h in hyps])


def score_transliteration(rows: list[dict]) -> dict:
    refs = [nfc(r["ref"]) for r in rows]
    hyps = [nfc(r["hyp"]) for r in rows]
    exact = sum(1 for r, h in zip(refs, hyps) if r == h)
    return {
        "n": len(rows),
        "failed": sum(1 for r in rows if r.get("error")),
        "top1_accuracy": round(100 * exact / len(rows), 1),
        "CER": round(100 * cer(refs, hyps), 1),
    }


def score_stt(rows: list[dict]) -> dict:
    tr = jiwer.Compose([jiwer.RemovePunctuation(), jiwer.RemoveMultipleSpaces(), jiwer.Strip()])
    refs = [tr(nfc(r["ref"])) for r in rows]
    hyps = [tr(nfc(r["hyp"])) or " " for r in rows]
    return {
        "n": len(rows),
        "failed": sum(1 for r in rows if r.get("error")),
        "WER": round(100 * jiwer.wer(refs, hyps), 1),
        "CER": round(100 * jiwer.cer(refs, hyps), 1),
    }


def self_check() -> None:
    """Sanity-check the scoring pipeline on known answers."""
    same = [{"ref": "भारत एक देश है", "hyp": "भारत एक देश है"}] * 3
    assert score_translation(same, "13a")["chrF++"] == 100.0
    assert score_transliteration(same)["top1_accuracy"] == 100.0
    assert score_stt(same)["WER"] == 0.0
    empty = [{"ref": "भारत", "hyp": "", "error": "x"}]
    assert score_translation(empty, "13a")["chrF++"] == 0.0
    assert score_transliteration(empty)["CER"] == 100.0
    # NFC: decomposed nukta (क + ़) equals precomposed क़
    assert score_transliteration([{"ref": "क़", "hyp": "क़"}])["top1_accuracy"] == 100.0
    print(f"self-check passed (sacrebleu {sacrebleu.__version__}, jiwer {getattr(jiwer, '__version__', '?')})")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--self-check", action="store_true")
    ap.add_argument(
        "--bleu-tokenize",
        default="flores200",
        help="sacrebleu tokenizer; flores200 (spBLEU, downloads a SentencePiece model once) suits Indic scripts",
    )
    a = ap.parse_args()
    if a.self_check:
        self_check()
        return 0

    results: dict = {"sacrebleu": sacrebleu.__version__, "translation": {}, "transliteration": {}, "stt": {}}
    for p in sorted((OUT / "translation").glob("*/*.jsonl")):
        results["translation"][f"{p.parent.name}/{p.stem}"] = {**score_translation(load(p), a.bleu_tokenize), "meta": meta(p)}
    for p in sorted((OUT / "transliteration").glob("*.jsonl")):
        results["transliteration"][p.stem] = {**score_transliteration(load(p)), "meta": meta(p)}
    for p in sorted((OUT / "stt").glob("*.jsonl")):
        results["stt"][p.stem] = {**score_stt(load(p)), "meta": meta(p)}

    if not any(results[k] for k in ("translation", "transliteration", "stt")):
        print("No outputs in bench/out — run `npm run bench:generate -- --task ...` first.", file=sys.stderr)
        return 1

    (ROOT / "results.json").write_text(json.dumps(results, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    md = ["# Indic quality benchmarks", "", "Scored by `scripts/bench/score.py` (sacrebleu / jiwer). Do not edit by hand.", ""]
    if results["translation"]:
        md += ["## Translation (FLORES-200 devtest)", "", "| system / pair | n | failed | chrF++ | BLEU |", "|---|---|---|---|---|"]
        md += [f"| {k} | {v['n']} | {v['failed']} | {v['chrF++']} | {v['BLEU']} |" for k, v in results["translation"].items()]
        first = next(iter(results["translation"].values()))
        md += ["", f"Signatures: `{first['chrf_signature']}`, `{first['bleu_signature']}`", ""]
    if results["transliteration"]:
        md += ["## Transliteration (Aksharantar test, roman → native)", "", "| lang | n | failed | top-1 accuracy % | CER % |", "|---|---|---|---|---|"]
        md += [f"| {k} | {v['n']} | {v['failed']} | {v['top1_accuracy']} | {v['CER']} |" for k, v in results["transliteration"].items()]
        md += ["", "Compare with IndicXlit's published Aksharantar results (Madhani et al., 2022) before claiming parity.", ""]
    if results["stt"]:
        md += ["## Speech-to-text", "", "| set | n | failed | WER % | CER % | note |", "|---|---|---|---|---|---|"]
        md += [f"| {k} | {v['n']} | {v['failed']} | {v['WER']} | {v['CER']} | {v['meta'].get('note', '')} |" for k, v in results["stt"].items()]
        md += [""]
    (ROOT / "RESULTS.md").write_text("\n".join(md) + "\n", encoding="utf-8")
    print("Wrote bench/results.json and bench/RESULTS.md")
    return 0


if __name__ == "__main__":
    sys.exit(main())
