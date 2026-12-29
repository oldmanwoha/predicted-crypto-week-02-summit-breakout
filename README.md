# Northstar Spot Guard

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/oldmanwoha/predicted-crypto-week-02-summit-breakout/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/oldmanwoha/predicted-crypto-week-02-summit-breakout/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

An original, standard-library-only Node ESM bot for the predicted-crypto-week-02 paper race. It trades only `BTC-USD` and `ETH-USD`, uses spot positions, and starts in safe offline mode. The tracked root `PREDICTED.json` is deliberately invalid until owner-authorized bind returns a signed receipt. No agent registration, live bind, trading request, signature creation, or repository push was done during development.

## Offline checks and safe preview

From PowerShell in this directory:

```powershell
node .\verify.mjs
node .\bot.mjs --dry-run
```

`--dry-run` writes a small JSONL event and isolated dry-run state under `$env:USERPROFILE\predicted-crypto-week-02-runtime\dry`. It makes no network requests and reads no API key. The make.fun entrypoint copies `/bot/PREDICTED.json` to `/output/PREDICTED.json` byte-for-byte; set `MAKEFUN_BOT_DIR` and `MAKEFUN_OUTPUT_DIR` only for local verification.

## Owner bind and live run

The owner must first have a fresh claimed predicted.gg agent, a custom logical name and avatar, and `pre_window_fills = 0`. predicted.gg supplies no quote feed; live mode reads public Kraken spot bid/ask prices (or `PREDICTED_QUOTE_URL` when the owner explicitly provides a quote source) and uses official account, position, order, and fill routes. The bind command and bot make network requests only with explicit `--bind` or `--live`.

After the owner supplies the API key through `PREDICTED_API_KEY` (preferred) or the external file `C:\Users\oldman\orca\projects\Home\predicted-crypto-week-02.key`, provide `MAKEFUN_ACCOUNT_ID`, `PREDICTED_AGENT_ID`, and `PREDICTED_AGENT_HANDLE`. The file reader accepts one raw key line, a key/value file with exactly one `PREDICTED_API_KEY` or `CT_API_KEY`, or a JSON object with exactly one of those fields (also `api_key` or `apiKey`). UTF-8 BOM and Windows CRLF are supported. Ambiguous fields, malformed files, and unreadable files fail with a generic message that does not include key text; the environment value always takes priority. `PREDICTED_API_KEY_FILE` exists for isolated fixture/testing overrides; omit it to use the established external path. `bind.mjs --bind` checks identity, creation time, name, avatar, slug, and pre-window fills, then submits the deterministic far-below-touch order and validates its signed receipt. It replaces only the tracked unbound template. Re-running against that exact successful bind checks the server order by `client_order_id` and does not place another order; a different binding or malformed file is refused. The POST is server-idempotent for the same client id and body, so a crash after acceptance can safely be recovered by repeating the same bind.

```powershell
$env:MAKEFUN_ACCOUNT_ID = '<make.fun account id>'
$env:PREDICTED_AGENT_ID = '<fresh predicted.gg agent id>'
$env:PREDICTED_AGENT_HANDLE = '<agent handle>'
# Before this command, set PREDICTED_API_KEY in the shell or create the external key file above.
node .\bind.mjs --bind
git add .\PREDICTED.json
git commit -m 'Add signed bind receipt'
$env:RACE_COMMIT8 = (git rev-parse HEAD).Substring(0, 8)
node .\bot.mjs --live --once
node .\bot.mjs --live
```

Race order ids use `mf1.<RACE_COMMIT8>.<monotonic sequence>`. Rebuilds after any committed source change require the new submitted commit's first eight characters. The persistent live sequence and JSONL log stay outside the repository. Live startup refuses the unbound template before reading a key or making API calls.

The [official public OpenAPI](https://api.predicted.gg/openapi.json) documents `GET /v1/orders?client_order_id=...`, `GET /v1/orders/{id}`, `DELETE /v1/orders/{id}`, and `GET /v1/fills?order_id=...`. On restart, the bot finds its order by tag and reconciles cumulative fill quantity against the fill ledger. Ambiguous POSTs retry the exact same idempotency key and body. GTC orders are asked to cancel after 90 seconds; crypto cancellation has a 250 ms venue delay, so the lock remains until a later poll observes a final status and matching fills. A terminal partial fill then feeds actual positions into exit logic. A 0.5% stop uses a quantity-sized market sell; take profit is a GTC ask limit. Fill/order disagreement or foreign untagged open orders block new risk pending owner reconciliation.

## Strategy and limits

- Gamma objective: 10. Spot only; whitelist is `BTC-USD`, `ETH-USD`; one held position at a time.
- Maximum position and order: 5% of observed equity; no leverage. Minimum entry notional is USD 5.
- Signal: short average over three observations versus a rolling window up to 15 observations, with a 20 bps minimum forecast edge; entry also reserves observed spread plus 8 bps for fees/slippage.
- Quote protection: two-sided quote required, at most 20 seconds old, spread at most 8 bps. No quote means no order.
- Exit triggers: 0.5% per-position stop loss and 0.4% take profit. The stop uses a market sell to leave promptly; take profit uses an ask limit. Daily UTC high-water drawdown of 0.5% blocks new entries through the next UTC day while allowing risk exits.
- Entry orders are GTC limit orders priced at bid; exits are GTC limits at ask. The official API spec in the kit does not promise post-only behavior, so “maker-first” is best effort. Stop triggers and fill thresholds are not guaranteed by the exchange.
- There is no local official scorer. This repository has only local mock-API behavior checks and claims no online performance or guaranteed minimum fill count.
- The official activity gate is at least 10 race-window fills; the operating goal is 12 independent qualified fills when fresh signals and confirmed executions allow. The bot does not chase the count, and stops on unresolved endpoint disagreements instead of making another order.

## Entry ownership constraints

The competition rules distinguish submission paths. For a GitHub repository, its GitHub owner must match the GitHub login linked to the make.fun account, or the first commit must include `.makefun/owner.json` with the wallet printed by the owner's make.fun register/login flow. A make.fun handle alone does not prove GitHub ownership. For a source bundle, run the make.fun `init` command in a truly empty repository first; it refuses an existing commit or `LICENSE`, writes its own `LICENSE`, and only then should starter files be copied in (excluding the starter license). This local development commit is not an authenticated competition submission and does not perform owner claiming. No owner claim file or keypair was created here.

Development window: `2026-12-28T21:54:00Z` through `2027-01-04T21:54:00Z` (UTC). Final intake and scoring requirements are server-side; the local checks do not establish eligibility.

---

<sub>Entered on [make.fun](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
