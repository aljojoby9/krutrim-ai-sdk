# Krutrim Cloud — measured capability report

Probed **2026-11-30T17:02:39.468Z** against `https://cloud.olakrutrim.com/v1` (keyless: error probes only).
Budget used: 4 calls, 0 tokens reported by the API.

Legend: ✅ works · ❌ answered but wrong/empty · 🙈 accepted but ignored · ⛔ rejected (4xx) · 💥 server error (5xx) · · skipped

## Measured vs documented

- Error `missing_auth`: 400 Authorization header is missing (content-type `text/plain; charset=utf-8`).
- Error `bad_key_chat`: 401 {"Heading":"Session Expired","message":"Your session has expired due to inactivity. Please log in again to access Krutrim Cloud Console.","CTA":"Log In"} (content-type `text/plain; charset=utf-8`).
- Error `bad_key_languagelabs`: 401 {"Heading":"Session Expired","message":"Your session has expired due to inactivity. Please log in again to access Krutrim Cloud Console.","CTA":"Log In"} (content-type `text/plain; charset=utf-8`).
- Error `unknown_model`: needs API key.
- Error `malformed_body`: needs API key.
- Error `max_tokens_too_large`: needs API key.
- With an invalid key, the SDK's error message is: "Session Expired: Your session has expired due to inactivity. Please log in again to access Krutrim Cloud Console." (HTTP 401).

