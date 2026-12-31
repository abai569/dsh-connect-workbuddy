# Local patches on top of official dsh-connect-workbuddy 5.43.12

Base: npm `dsh-connect-workbuddy@5.43.12` (baseline commit `8045069`).
Local fork version: `5.43.14`.

This file exists so upstream updates can be followed by comparing only this patch commit.

## Local behavior

- Session route fallback: if the Host/session account route throws or returns `null`, fall back to the global account/pool selection instead of failing closed with local 403 `account_unavailable`.
- Response notices:
  - prefix `workbuddy` instead of `[dsh-connect-workbuddy]`;
  - split server failures into `上游 5xx`, `连接中断（socket 异常）`, `网络连接失败（错误码）`, `请求已取消`;
  - name the actual account that answered: `workbuddy「A」原因，已改用「B」回答`.
- Free quota fallback:
  - `quotaFallbackEnabled` / `quotaFallbackModelId` schema and status config;
  - on `soft_rate` / 6004 after pool failover, retry once with the configured fallback model;
  - notice `workbuddy免费额度已用完，已自动切换至 <label> 回答`;
  - switch live sessions/default model on success and restore original free model after reset.
- Temporary anomaly cooling / auto re-probe:
  - HTTP 5xx and status-0 `fetch failed` / `UND_ERR_SOCKET` / `ECONNRESET` use a synchronous in-memory 10-minute bench plus persisted cooldown;
  - first re-probe after 2 minutes; failed re-probe every 2 minutes; successful re-probe restarts the 10-minute bench and stops re-probing;
  - non-anomaly transient outcomes keep widening backoff; conclusive outcomes are never re-probed.
- Saved account repair: when the saved `accounts.<region>` is outside `memberAccountIds`, align it to the pool-selected winner.

## Validation

- `node --check lib/index.js`
- Key string/feature assertions on bundled `lib/index.js`
