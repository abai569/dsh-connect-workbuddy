# Local patches on top of official dsh-connect-workbuddy 5.43.12

Base: npm `dsh-connect-workbuddy@5.43.12` (baseline commit `8045069`).
Local fork version: `5.43.25`.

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
  - restore guard: never treat another model's `ok` probe (or a stale pre-fallback origin probe) as proof the original model recovered. Restore only from a fresh origin-model `ok` probe, or after the recorded origin reset time by actively probing the original model; a repeated 6004 updates the reset snapshot and re-arms. Manual test success wakes the restore check. Startup reconstruction ignores pre-restart origin probes.
  - suppress the account-failover notice when the fallback account selection ends on the same account that started the turn; the quota-fallback notice is sufficient.
- Model-path transport/server failures:
  - on HTTP 5xx or status-0 `fetch failed` / `UND_ERR_SOCKET` / `ECONNRESET`, stop account failover for that model instead of retrying every pool member; only the account that actually failed is cooled;
  - fallback-model candidate attempts record a non-6004 failure against the target account and candidate model id, not the original account/model;
  - the terminal server error response carries `x-should-retry: false`, so the host does not auto-retry the same broken model route and burn the rest of the pool.
- Temporary anomaly cooling / auto re-probe:
  - HTTP 5xx and status-0 `fetch failed` / `UND_ERR_SOCKET` / `ECONNRESET` use a synchronous in-memory 10-minute bench plus persisted cooldown;
  - first re-probe after 2 minutes; failed re-probe every 2 minutes; successful re-probe restarts the 10-minute bench and stops re-probing;
  - non-anomaly transient outcomes keep widening backoff; conclusive outcomes are never re-probed.
- Saved account repair: when the saved `accounts.<region>` is outside `memberAccountIds`, align it to the pool-selected winner.
- Free-quota status wording: `rate-limited` probes/results whose upstream body carries business code 6004 display `免费额度已用完` / `Free quota exhausted` in the pool card, composer mark, test result and test log; pool-shortfall and cascade-pause messages make the same distinction. Generic 429 rate limits still display `被限流`.
- Model discovery stays local: `ctx.llm.registerModelDiscovery` returns the live/saved catalog immediately instead of awaiting upstream `fetchModels` + `fetchModelBusy`; upstream refreshes continue in the background. This prevents the DSH model picker from hanging on `正在加载模型...` (or delaying the next request) for 30–100s when the CN catalog endpoint is slow or resetting.
- 「绑定当前账号」按钮：账号页「扫码登录」前新增按钮，读取桌面 live 凭据并以 `desktop` 只读来源保存到当前区域 vault，进入账号池供测试/勾选；不改桌面端 auth、不新建 OAuth 会话，凭据长期保留直到删除账号。

## Validation

- `node --check lib/index.js`
- Key string/feature assertions on bundled `lib/index.js`
