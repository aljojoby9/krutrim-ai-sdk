# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] — 2026-11-30

### Added

- **Live capability probe** (`npm run probe`): raw requests to every model × feature, recorded as fixtures in `tests/fixtures/live/`, verdicts in `probe/REPORT.md` and generated `src/capabilities.generated.ts`. Keyless mode probes error shapes only.
- **Capability-aware chat model**: `structuredOutputs` (`auto` | `json_schema` | `json_object` | `tool`) picks a measured strategy, including forced-tool `streamObject`. Also streamed usage via `stream_options` when measured or `streamUsage: true`, `<think>` reasoning extraction (`extractReasoning`), and warnings for measured-unsupported image input, tools and `reasoning_effort`.
- `getModelCapabilities`, `supports`, `CAPABILITIES_PROBED_AT`; `ThinkTagSplitter`, `splitThinkTags`.
- **Indic token estimator**: `estimateTokens`, `estimateInputCostINR` and `countByScript`, driven by per-script rates measured from real `usage.prompt_tokens` (`npm run bench:tokens`). They return `undefined` instead of guessing.
- **Benchmark harness**: `bench:generate` (FLORES-200, Aksharantar, STT manifest, TTS→STT roundtrip) and `bench:score` (sacrebleu chrF++/spBLEU, jiwer CER/WER).
- Replay tests over recorded fixtures, fast-check re-chunking invariance at byte level, CI on Node 18–24, publint + attw, nightly drift workflow.
- Usage now maps `cached_tokens` and `reasoning_tokens` when the API reports them.

### Fixed

- An invalid API key produced an **empty** error message: Krutrim's `{"message":{…}}` body failed the schema and its edge sends no status text. All observed error shapes are now parsed, and "Session Expired" is explained as a bad key.
- HTTP status never reached error guidance, so 401/429/5xx tips only fired on keyword matches.
- Streamed tool calls whose arguments never became valid JSON (for example no-argument tools) were silently dropped.
- `streamObject` / streamed structured output sent no `response_format`.
- Per-call `providerOptions.krutrim` are now applied over model settings, instead of the other way round.
- CommonJS consumers received ESM type declarations ("Masquerading as ESM"); `exports` now has per-condition `types`.

## [0.1.1] — 2026-07-13

### Added

- **`transliterate({ to, from })`** — Sarvam-compatible DX (chat-backed; no dedicated Bhashik endpoint)
- **`languageIdentification()`** — alias of `languageDetection()` (Sarvam naming)
- **`summarization()`** / **`sentiment()`** — Bhashik Language Labs helpers
- Sarvam-style overloads: `speech(model, language)`, `transcription(model, language)`, `translation(model, settings)`

## [0.1.0] — 2026-07-13

### Added

- Initial public release of **krutrim-ai-sdk**
- `createKrutrim` / default `krutrim` provider for Vercel AI SDK v6
- Chat completions: `generateText`, `streamText`, tool calling, structured output path
- OpenAI-compatible client for `https://cloud.olakrutrim.com/v1`
- API key via `KRUTRIM_API_KEY` or `KRUTRIM_CLOUD_API_KEY`
- Model aliases and exports (`KRUTRIM_CHAT_MODELS`, `resolveModelId`, …)
- Embedding models (`embedding` / `textEmbeddingModel`)
- Lightweight Bhashik helpers: speech (TTS), transcription (STT), language detection, translation
- Indic helpers: `indicResponsePrompt`, `transliterationNotes`, `indicSupportAgentPrompt`, language maps
- India-aware error enrichment (rate limits, INR credits, region, invalid model)
- Examples, tests, MIT license, contributing docs

[0.2.0]: https://github.com/aljojoby9/krutrim-ai-sdk/releases/tag/v0.2.0
[0.1.1]: https://github.com/aljojoby9/krutrim-ai-sdk/releases/tag/v0.1.1
[0.1.0]: https://github.com/aljojoby9/krutrim-ai-sdk/releases/tag/v0.1.0
