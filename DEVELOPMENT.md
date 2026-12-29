# Development record

## Acceptance condition

驗收條件：以零依賴 Node 22 ESM 建立離線安全 bot，透過單一 30 秒內不連外、不讀真實 key 的命令驗證原始入口 bytes、bind／live fixture、風控與重啟對帳，且倉庫乾淨並只有一筆初始 commit。

## Decisions

- Chose Node ESM because the signed kit provides a Node 22 starter and the local runtime is Node v26.13.0; source uses Node 22 ESM and built-in modules.
- Kept the make.fun entrypoint separate from the live bot. It only copies `PREDICTED.json` bytes and performs no network, credential, state, or strategy work.
- Added a tracked invalid `PREDICTED.json` template. Live mode rejects it before reading credentials or making API requests. Bind can replace only this template. It recognizes the same existing bind only after profile preflight plus a matching server order lookup; after a crash with the template still present, the same-body POST uses the venue's idempotency key.
- Read the official public `https://api.predicted.gg/openapi.json` only. It documents `GET /v1/orders` with a `client_order_id` filter, `GET /v1/orders/{id}`, `DELETE /v1/orders/{id}`, `GET /v1/fills?order_id=...`, account and positions, order states, and exact same-client-id/body POST idempotency. Crypto cancellation has a 250 ms venue delay.
- Live prices come from public Kraken spot ticker by default; `PREDICTED_QUOTE_URL` can supply a two-sided quote with an explicit timestamp. The bot persists exact submit requests, replays ambiguous POSTs with the same id, discovers tagged orders after state loss, reconciles cumulative `filled_qty` against fills, requests cancel after 90 seconds, and holds until terminal status and matching fills. After partial cancellation it reads actual position quantity and may exit; the stop is a quantity-sized market sell and take-profit is an ask limit.
- Unknown or multiple untagged open orders and order/fill disagreement block new orders pending owner reconciliation. This makes the response bounded and conservative when server data disagrees.
- Bind preflight requires matching agent id/handle, custom avatar, logical name, creation at or after competition opening, exact slug, and `pre_window_fills === 0`. The one bind order is BTC-USD / crypto / buy / limit / qty 0.0001 / price 1 / GTC with the deterministic official nonce.
- Risk settings: gamma 10; allowed markets BTC-USD and ETH-USD; one position; max position/order USD 5% of equity; USD 5 minimum entry; per-position stop loss 0.5%; take profit 0.4%; UTC high-water daily drawdown lock 0.5% (new entries only); max quote age 20 seconds; max spread 8 bps; forecast edge 20 bps; cost reserve 8 bps; GTC order max age 90 seconds; cancel retry interval 10 seconds. These do not guarantee fills or stop prices.
- Runtime state and JSONL logs are outside the repository and separated by dry/live mode. Bind, real live API calls, owner claim, actual signatures, bundle, submission, and push were not performed. No local official scorer exists.

## Verification

The single repeatable command is `node .\verify.mjs`. It uses the actual checkout `main.ts`, `bind.mjs`, and `bot.mjs`, a localhost mock API and quote source, mock-only key text, and temporary files. No actual key, public API call, or external write is used during verification.

Final run: `2026-12-29 12:15:25 UTC`, exit code 0, 1,860 ms.

```json
{
  "ok": true,
  "checks": [
    "bind wire and profile rejection",
    "tag counter persists across restarts",
    "unsupported and unsafe quotes are refused",
    "small spot orders and unresolved-order lock",
    "single stop, take profit, daily stop, and UTC reset",
    "two actual checkout entrypoint runs preserve identical raw bytes",
    "user dry-run has no API calls and isolates runtime state",
    "bind replaces placeholder, accepts only the same bind, and recovers an accepted POST idempotently",
    "live entry rejects committed unbound placeholder before any API access",
    "bind-to-live flow: restart recovery, partial-fill ledger, bounded cancel, risk exit, and continued tagged trading after fills",
    "file size and credential-literal scan"
  ],
  "elapsed_ms": 1860,
  "network": "localhost fixture only",
  "keys": "mock-only"
}
```

The tests do not demonstrate online performance. Server-side gates still require a fresh active agent, zero pre-window/out-of-class fills, complete signed window, logical profile/avatar, at least 10 qualified fills, and at least 80% tagged accepted orders. The operational fill goal is 12 independent qualified fills when genuine signals and fills allow, never a guarantee. Dev closes at `2027-01-04T21:54:00Z`; final window closes at `2027-01-05T03:54:00Z`.
