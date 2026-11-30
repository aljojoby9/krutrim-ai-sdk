# Findings — 2026-11-30

Hand-written analysis. The generated matrix is in [`REPORT.md`](REPORT.md) and
[`capabilities.json`](capabilities.json). Every finding below gives its
evidence and says whether that evidence is **live** (recorded from
`cloud.olakrutrim.com`) or **synthetic** (a hand-written fixture that
reproduces a case the code mishandles).

**Scope of this run:** no API key was available, so only the keyless error
probes ran against the live API. Model-by-feature behaviour is still unmeasured.

## Defects found and fixed

### 1. Invalid API key → empty error message (live)

- **Evidence:** `tests/fixtures/live/errors/bad_key_chat.json`,
  `bad_key_languagelabs.json`. Krutrim answers a bad key with HTTP 401,
  `content-type: text/plain`, and the body
  `{"message":{"Heading":"Session Expired","message":"Your session has expired…","CTA":"Log In"}}`.
- **Old behaviour:** `message` is an object, so the old error schema rejected
  it. `createJsonErrorResponseHandler` then fell back to `response.statusText`,
  which is `""` because Krutrim's edge sends no reason phrase. With v0.1.1 a
  bad key produced `APICallError` with an **empty message**. The first probe
  run recorded this in `capabilities.json` (`errors.sdk_bad_key.sdkMessage: ""`).
- **Fix:** `src/error.ts`. A custom failed-response handler accepts every
  observed shape, never drops the body text, and explains that "Session
  Expired" means a bad API key.
- **Proof:** `tests/errors.replay.test.ts`. All 6 tests fail on v0.1.1 and pass now.

### 2. HTTP status never reached the guidance (synthetic + code)

- `enhanceKrutrimErrorMessage(raw, statusCode)` was always called without
  `statusCode`, so its 401/404/429/5xx branches only fired if the text
  happened to contain a keyword. The old unit tests called the function
  directly with a status, which hid this.
- **Proof:** the 429 `"slow down"` case in `tests/errors.replay.test.ts`.

### 3. Missing Authorization header → HTTP 400, not 401 (live)

- `tests/fixtures/live/errors/missing_auth.json`. The old tips keyed on 401
  and "unauthorized", so they never fired. The new handler matches
  "authorization header".

### 4. Streamed tool call with no arguments silently dropped (synthetic)

- A tool call whose arguments never became parseable JSON (a no-parameter
  tool that streams `""`, or truncation) was never emitted, and nothing
  reported it.
- **Fix:** unfinished tool calls are emitted at end of stream (`""` → `{}`).
- **Proof:** `tests/stream.replay.test.ts`, "emits a tool call that streamed
  no arguments". Fails on v0.1.1.

### 5. Structured output dropped in streams (code)

- `response_format` was only sent when `stream === false`, so `streamObject`
  sent no schema at all and gave no warning.
- **Proof:** `tests/capabilities.test.ts`, "sends json_schema in streams".

### 6. Model settings overrode per-call `providerOptions` (code)

- `{ ...providerOptions.krutrim, ...this.settings }` gave model-level settings
  precedence over per-call options. That's reversed now. Proof: "lets per-call
  providerOptions override model settings".

### 7. CommonJS consumers got ESM type declarations (external tool)

- `@arethetypeswrong/cli` reported "👺 Masquerading as ESM" for
  `node16 (from CJS)`, and publint warned about the same `exports` map.
- **Fix:** separate `types` per `import` / `require` condition. Both tools
  are now clean, and CI runs them.

## Unverified until an authenticated probe runs

- Whether streams carry usage without `stream_options.include_usage`. The
  SDK only adds it when measured (or when `streamUsage: true` is set).
- Which models enforce `json_schema`, support tools, `tool_choice`, vision,
  `reasoning_effort`, and where reasoning text appears.
- Whether `GET /v1/models` works with a valid key (keyless it returns 400/401),
  and which `src/models.ts` IDs exist. The lowercase aliases (`krutrim-2`)
  are probed as separate IDs to test case-sensitivity.
- Language Labs request shapes (translation, LID, sentiment, summarization,
  TTS, STT). These are probed through the SDK so the recorded request is
  exactly what the SDK sends.
- Translation, transliteration and STT quality. The `transliterate` helper
  is an LLM prompt, not an endpoint. If its Aksharantar score is far below
  IndicXlit's published results, the README should say so or the helper
  should go.
