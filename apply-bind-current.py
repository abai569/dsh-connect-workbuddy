from pathlib import Path

BASE = Path('C:/Users/57064/app/repairs/workbuddy-official-patch/lib')


def patch(path, replacements):
    raw = path.read_bytes().decode('utf-8')
    assert '\r\n' in raw, 'expected CRLF file'
    text = raw.replace('\r\n', '\n')
    for old, new in replacements:
        count = text.count(old)
        if count != 1:
            raise SystemExit(f'{path.name}: expected 1 match, got {count} for {old[:80]!r}')
        text = text.replace(old, new, 1)
    path.write_bytes(text.replace('\n', '\r\n').encode('utf-8'))
    print(f'patched {path.name}: {len(replacements)} hunks')


patch(BASE / 'index.js', [
    (
        'const WORKBUDDY_OAUTH_PATH = "/plugins/dsh-connect-workbuddy/oauth";\n',
        '''const WORKBUDDY_OAUTH_PATH = "/plugins/dsh-connect-workbuddy/oauth";
		/**
		 * 绑定桌面端当前登录账号到本插件的账号池：读取桌面端 live 凭据，
		 * 以 desktop 只读来源保存一份到插件 vault，便于测试/勾选轮换。
		 * POST + loopback-only，与 OAuth 落盘同级。
		 */
		const WORKBUDDY_BIND_CURRENT_PATH = "/plugins/dsh-connect-workbuddy/bind-current";
''',
    ),
    (
        '''		endpointRegion({
			path: WORKBUDDY_OAUTH_PATH,
			method: "POST"
		}, async (req, res, region) => {''',
        '''		endpointRegion({
			path: WORKBUDDY_BIND_CURRENT_PATH,
			method: "POST"
		}, async (req, res, region) => {
			const bindCurrent = deps.bindCurrent;
			if (bindCurrent === void 0) return json(res, 503, {
				reason: "bind-current-unavailable",
				error: "Binding the current desktop account is not available in this build"
			});
			json(res, 200, await bindCurrent(region));
		});
		endpointRegion({
			path: WORKBUDDY_OAUTH_PATH,
			method: "POST"
		}, async (req, res, region) => {''',
    ),
    (
        '''			oauth: {
				async start(region) {''',
        '''			/**
			 * 绑定桌面端当前登录账号（对应卡片「绑定当前账号」按钮）。
			 *
			 * 只取 live 桌面 auth 文件（workbuddy-desktop.info /
			 * workbuddy-desktop-ai.info）对应的凭据，写入当前区域 vault 并
			 * 保持 desktop 只读来源：凭据会长期保存、可测试/勾选进账号池，
			 * 但插件不会主动刷新这份 token，也不会改动桌面端 auth 文件。
			 */
			async bindCurrent(region) {
				const store = stacks[region].store;
				const credentials = await store.readAll();
				const live = credentials.find((credential) => {
					if (tt(credential) !== "desktop") return false;
					const filePath = credential.filePath;
					if (typeof filePath !== "string") return false;
					const name = et(filePath);
					return name === "workbuddy-desktop.info" || name === "workbuddy-desktop-ai.info";
				});
				if (live === void 0) return {
					ok: false,
					error: "未检测到桌面端当前登录账号，请先在桌面端登录 WorkBuddy 后再绑定"
				};
				const accountId = await store.addOAuthAccount({
					...live,
					owner: "desktop",
					source: "dsh"
				}, "desktop");
				const accountName = (await store.accounts().catch(() => [])).find((account) => account.id === accountId)?.accountName ?? live.nickname ?? "";
				return {
					ok: true,
					accountId,
					accountName
				};
			},
			oauth: {
				async start(region) {''',
    ),
])

patch(BASE / 'client.js', [
    (
        '\t\tconst WORKBUDDY_OAUTH_PATH = "/plugins/dsh-connect-workbuddy/oauth";\n',
        '''\t\tconst WORKBUDDY_OAUTH_PATH = "/plugins/dsh-connect-workbuddy/oauth";
		/** 绑定桌面端当前登录账号到插件 vault（POST + loopback-only）。 */
		const WORKBUDDY_BIND_CURRENT_PATH = "/plugins/dsh-connect-workbuddy/bind-current";
''',
    ),
    (
        '''			const [addedAccountName, setAddedAccountName] = (0, react.useState)("");
			const mounted = (0, react.useRef)(true);''',
        '''			const [addedAccountName, setAddedAccountName] = (0, react.useState)("");
			const [bindState, setBindState] = (0, react.useState)({ busy: false, ok: false, text: "" });
			const bindBusyRef = (0, react.useRef)(false);
			const mounted = (0, react.useRef)(true);''',
    ),
    (
        '''			/** Re-open the sign-in page from the waiting dialog (no new session).''',
        '''			/** Bind the desktop app's current signed-in account into this region's
			 * vault. Saved as a desktop-owned read-only copy so it joins the pool
			 * without the plugin refreshing or replacing the desktop session. */
			const bindCurrent = async () => {
				if (bindBusyRef.current || loginInFlight) return;
				bindBusyRef.current = true;
				setBindState({ busy: true, ok: false, text: "" });
				const controller = beginRequest();
				try {
					const response = await fetch(resolveRequestUrl(withWorkBuddyRegion(WORKBUDDY_BIND_CURRENT_PATH, region)), {
						method: "POST",
						headers: {
							"content-type": "application/json",
							accept: "application/json"
						},
						credentials: "same-origin",
						body: "{}",
						signal: controller.signal
					});
					const body = await response.json().catch(() => ({}));
					if (!mounted.current || controller.signal.aborted) return;
					if (!response.ok || body.ok === false) throw new Error(body.error ?? `HTTP ${response.status}`);
					const accountName = typeof body.accountName === "string" && body.accountName !== "" ? body.accountName : t("row.accountUnnamed");
					setBindState({
						busy: false,
						ok: true,
						text: t("row.bindCurrentDone", { accountName })
					});
					await settlesWithin(Promise.resolve(onAdded?.()), SYNC_SETTLE_TIMEOUT_MS);
				} catch (error) {
					if (!mounted.current || controller.signal.aborted) return;
					setBindState({
						busy: false,
						ok: false,
						text: t("row.bindCurrentError", { message: error instanceof Error ? error.message : String(error) })
					});
				} finally {
					bindBusyRef.current = false;
					endRequest(controller);
					if (mounted.current) setBindState((state) => state.busy ? { ...state, busy: false } : state);
				}
			};
			/** Re-open the sign-in page from the waiting dialog (no new session).''',
    ),
    (
        '''					phase.kind === "finished" ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {''',
        '''					bindState.text !== "" ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {
						className: `dsm-workbuddy-bar-status ${bindState.ok ? "dsm-workbuddy-bar-ok" : "dsm-workbuddy-bar-error"}`,
						children: bindState.text
					}) : null,
					phase.kind === "finished" ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("p", {''',
    ),
    (
        '''					/* @__PURE__ */ (0, react_jsx_runtime.jsx)("div", {
						className: "dsm-workbuddy-bar-actions",
						children: /* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
							type: "button",
							className: "dsm-btn dsm-btn-outline",
							disabled: loginInFlight,
							onClick: beginSignIn,
							children: phase.kind === "opening" ? t("row.oauthStarting") : t(startKey)
						})
					}),''',
        '''					/* @__PURE__ */ (0, react_jsx_runtime.jsxs)("div", {
						className: "dsm-workbuddy-bar-actions",
						children: [
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								className: "dsm-btn dsm-btn-outline",
								disabled: loginInFlight || bindState.busy,
								onClick: bindCurrent,
								children: bindState.busy ? t("row.bindCurrentBusy") : t("row.bindCurrent")
							}),
							/* @__PURE__ */ (0, react_jsx_runtime.jsx)("button", {
								type: "button",
								className: "dsm-btn dsm-btn-outline",
								disabled: loginInFlight,
								onClick: beginSignIn,
								children: phase.kind === "opening" ? t("row.oauthStarting") : t(startKey)
							})
						]
					}),''',
    ),
    (
        '''			"row.oauthStart": "Sign in with QR code",''',
        '''			"row.oauthStart": "Sign in with QR code",
			"row.bindCurrent": "Bind current account",
			"row.bindCurrentBusy": "Binding…",
			"row.bindCurrentDone": "Bound “{accountName}”. Credential saved in this plugin.",
			"row.bindCurrentError": "Binding failed: {message}",''',
    ),
    (
        '''			"row.oauthStart": "扫码登录",''',
        '''			"row.oauthStart": "扫码登录",
			"row.bindCurrent": "绑定当前账号",
			"row.bindCurrentBusy": "绑定中…",
			"row.bindCurrentDone": "已绑定「{accountName}」，凭据已保存到本插件。",
			"row.bindCurrentError": "绑定失败：{message}",''',
    ),
])
