# Local patches on top of official dsh-connect-workbuddy 5.43.12

Base: npm `dsh-connect-workbuddy@5.43.12` (baseline commit `8045069`).
Local fork version: `5.43.21`.

This file exists so upstream updates can be followed by comparing only this patch commit.

## Local behavior

- Session route fallback: if the Host/session account route throws or returns `null`, fall back to the global account/pool selection instead of failing closed with local 403 `account_unavailable`.
- Response notices:
  - prefix `workbuddy` instead of `[dsh-connect-workbuddy]`;
  - split server failures into `上游 5xx`, `连接中断（socket 异常）`, `网络连接失败（错误码）`, `请求已取消`;
  - name the actual account that answered: `workbuddy「A」原因，已改用「B」回答`.
- Free quota fallback chain:
  - `quotaFallbackEnabled` / `quotaFallbackModelId` schema and status config;
  - on `soft_rate` / 6004 for the current model, try every other zero-multiplier (free) chat model in catalog order first, then the configured fallback target;
  - per-model × per-account 6004 ledger records reset times independently of the single persisted probe, so candidate models cannot ping-pong; routing reads the same ledger whether `cascadeGuard` is on or off;
  - each candidate model selects its own eligible account; non-6004 errors stop the chain and surface the real error;
  - free-to-free notice `workbuddy「<current>」免费额度已用完，已切换至「<candidate>（免费）」回答`; paid target keeps `workbuddy免费额度已用完，已自动切换至 <label> 回答`;
  - successful switch updates live conversation model pills (composer label) and the default model across the chain; restore after the original model's quota resets returns only auto-switched sessions/default to the original model.
- Temporary anomaly cooling / auto re-probe:
  - HTTP 5xx and status-0 `fetch failed` / `UND_ERR_SOCKET` / `ECONNRESET` use a synchronous in-memory 10-minute bench plus persisted cooldown;
  - first re-probe after 2 minutes; failed re-probe every 2 minutes; successful re-probe restarts the 10-minute bench and stops re-probing;
  - non-anomaly transient outcomes keep widening backoff; conclusive outcomes are never re-probed.
- Saved account repair: when the saved `accounts.<region>` is outside `memberAccountIds`, align it to the pool-selected winner.
- Free-quota status wording: `rate-limited` probes/results whose upstream body carries business code 6004 display `免费额度已用完` / `Free quota exhausted` in the pool card, composer mark, test result and test log; pool-shortfall and cascade-pause messages make the same distinction. Generic 429 rate limits still display `被限流`.

## Validation

- `node --check lib/index.js`
- Key string/feature assertions on bundled `lib/index.js`
