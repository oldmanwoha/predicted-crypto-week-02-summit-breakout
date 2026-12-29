# Development record

## Decisions

- Based on the existing `fd8266f` initial commit; this repair is a new child commit and does not amend or rewrite that commit.
- Restored the complete MIT license text from the official starter and added `SPDX-License-Identifier: MIT` as required by RULES.txt line 219.
- Bind and live bot share one key reader. `PREDICTED_API_KEY` wins; otherwise it reads the existing external Windows key path. The reader accepts one raw token, key/value files with exactly one `PREDICTED_API_KEY` or `CT_API_KEY`, or JSON objects with exactly one of those fields plus `api_key`/`apiKey`. It normalizes BOM/CRLF, never takes an arbitrary first line, and emits a generic error without key content. `PREDICTED_API_KEY_FILE` is a test/fixture override only.
- Tests use temporary fictional key values only. The owner's actual key file was not opened and no fixture value is printed by assertions or errors.

## Verification

`node .\verify.mjs`: exit 0, 1,955 ms at `2026-12-29 12:31:42 UTC`, 14 named checks: bind wire/profile rejection; tag persistence; unsafe market/quote rejection; small spot orders/pending lock; stop/take-profit/daily stop/UTC reset; full MIT license pass and truncation/SPDX failures; raw/multiline/JSON key formats, BOM/CRLF, precedence, bad format and sanitized errors; byte-equal two-run entrypoint output; isolated dry-run; placeholder-only bind and same-binding recovery; JSON key-file application fallback without printing; live placeholder refusal before API; bind-to-live partial-fill/restart/cancel/stop/continue integration; and file-size/secret-literal scan.

`node .\bot.mjs --dry-run`: exit 0, 122 ms, reported `network:false` and `orders:false`. This test did not open the configured external key file.

RULES.txt 35 and competition.yaml 57 set the `PREDICTED.json` UTF-8 JSON cap to 16,384 bytes; the generated `predicted-counts.json` cap is 65,536 bytes. The verifier also enforces a conservative 16,384-byte ceiling on every repository file. Tracked byte sizes are recorded by the final review before commit.

No real bind/order/signature/submit/push or online scoring occurred. Server-side activity gates and 12-fill operating target remain unguaranteed.
