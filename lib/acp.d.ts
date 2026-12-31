import { Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import "@deepseek-ai/dsh-settings";
import "@earendil-works/pi-ai";
import "@deepseek-ai/dsh-llm-pi-ai";
import "@deepseek-ai/dsh-attachment";
//#region src/promo.d.ts
/**
 * WorkBuddy promotion & tier badges — the upstream's own "this model is on
 * offer" annotation, parsed and resolved against the wall clock.
 *
 * WHY A SEPARATE MODULE, AND WHY IT COSTS NO REQUEST. The upstream ships the
 * badges inside the SAME `/v3/config` document that already carries the model
 * roster: `data.modelPromotions` and `data.modelTiers` sit beside
 * `data.models` (observed on the global feed, 2026-10-21). The plugin already
 * reads that document for the roster, so drawing a promotion badge adds ZERO
 * upstream traffic — it only adds a parser, because the document is not a
 * clean list of promotions: the same `modelPromotions` array also carries
 * NON-promotion entries (`hy-image-3.5`, `kling-video-v3` — entries with
 * `tags` / `videoGeneration` and no `modelIds` and no `badge`). Those must be
 * dropped, not rendered.
 *
 * WHY THE RESOLUTION LIVES HERE AND NOT IN THE FETCHER. A badge is a function
 * of the clock, not of the fetch: the upstream's windows are wall-clock
 * windows in a named zone (`schedule.daily`, e.g. `23:00`–`7:50` in
 * `Asia/Shanghai`) and absolute windows (`schedule.validFrom` /
 * `schedule.validUntil`). Picking the badge once, at parse time, FREEZES it —
 * a badge read at 22:59 would still claim "night discount" at 08:00 the next
 * morning. So the parser keeps EVERY candidate and the RENDERER asks for the
 * one that holds at the moment it draws. The card re-renders at least once a
 * minute while it is open (it polls the usage route), so a window edge is
 * picked up within a minute without a second timer.
 *
 * THE SHAPES THIS PARSER ACCEPTS (all observed on the global feed's
 * `/v3/config`, 2026-10-21 — the CN feed publishes the same two arrays, with
 * Chinese labels and the extra fields listed at the end of this header):
 *
 *   {
 *     id: 'hy3-free-trial-202608',
 *     kind: 'discount',
 *     enabled: true,
 *     priority: 200,
 *     modelIds: ['hy3'],
 *     badge: { label: 'Free now', color: '#FF0000', display: 'activeOnly' },
 *     discount: { discountedCredits: '0x', displayMode: 'replace', factor: 0 },
 *     hover: { textZh: 'Aug 6 – Oct 31: Free daily use with unlimited credits.' },
 *     schedule: {
 *       timezone: 'Asia/Shanghai',
 *       validFrom: '2026-07-06T00:00:00+08:00',
 *       validUntil: '2026-11-01T00:00:00+08:00',
 *     },
 *   }
 *
 * and the tier shape (`data.modelTiers`), which has the same `badge` /
 * `modelIds` / `priority` core, no `schedule`, and a `requiredUserType`:
 *
 *   {
 *     id: 'gpt-pro-only',
 *     badge: { label: 'Pro Only', labelEn: 'Pro Only', color: '#009273' },
 *     hover: { textEn: 'Exclusive to Pro subscribers.', textZh: '模型仅面向 Pro 用户开放。' },
 *     modelIds: ['gpt-6-astra', …],
 *     priority: 200,
 *     requiredUserType: 'standard',
 *     tier: 'standard',
 *   }
 *
 * THE CN FEED IS THE SAME FEED, READ AS THE APP READS IT. The CN gateway
 * publishes `modelPromotions` (8 entries, measured 2026-10-21) and
 * `modelTiers` (1 entry) in the SAME `/v3/config` document — with Chinese
 * labels (`夜间折扣` / `限时免费` / `夜间免费` / `独家限免` / `限时折扣` /
 * `订阅优先`), a `schedule.daily` night window, a base64 `badge.icon` and an
 * optional `badge.display: 'activeOnly'`. Those richer shapes are exactly what
 * this parser accepts below.
 *
 * They are visible only to the APP's product identity: the CLI channel's
 * answer to the same URL publishes neither array, because it is a strict
 * subset of the app channel's document. The plugin therefore reads the
 * product configuration as the app does (`PRODUCT_UA` in `src/upstream.ts`) —
 * which is why a CN account sees the same badges here as in the WorkBuddy
 * app, without a second upstream request.
 *
 * @module dsh-connect-workbuddy/promo
 */
/** How the upstream wants the badge to appear. */
interface WorkBuddyPromoBadge {
  /**
   * The badge's own wording, region-localized ("限时免费" on the CN feed,
   * "Free now" on the global one).
   */
  label: string;
  /** The English wording, when the upstream publishes one. */
  labelEn?: string;
  /** A compact wording, when the upstream publishes one. */
  shortLabel?: string;
  /** The English compact wording, when the upstream publishes one. */
  shortLabelEn?: string;
  /**
   * The badge's colour, as a hex string ("#009273").
   *
   * The upstream publishes it for most promotions and omits it for others
   * (the CN tier entry has none), so the renderer treats it as optional.
   */
  color?: string;
  /**
   * `'activeOnly'` — the badge belongs to the promotion's RUNNING period and
   * must disappear when the promotion is over.
   *
   * Absent — the badge is STANDING: it describes the model for as long as the
   * promotion itself lasts, while the promotion's daily window governs only
   * the discount. The upstream uses this for its night-discount pairs, where
   * one entry carries the badge plus the night hours and a second, separate
   * entry carries the same badge plus the daytime hours.
   */
  display?: 'activeOnly';
}
/** One daily window, as wall-clock times in `schedule.timezone`. */
interface WorkBuddyPromoWindow {
  /** `'HH:mm'`, inclusive. */
  start: string;
  /**
   * `'HH:mm'`, exclusive.
   *
   * `end` at or before `start` means the window CROSSES MIDNIGHT: `23:00` to
   * `7:50` is the observed CN night window.
   */
  end: string;
}
/** When a promotion runs. */
interface WorkBuddyPromoSchedule {
  /** The IANA zone the daily windows are written in ("Asia/Shanghai"). */
  timezone?: string;
  /** Epoch milliseconds; the promotion has not started before it. */
  validFrom?: number;
  /** Epoch milliseconds; the promotion is over AT it. */
  validUntil?: number;
  /** The daily windows, when the upstream publishes them. */
  daily?: readonly WorkBuddyPromoWindow[];
  /**
   * The upstream PUBLISHED `daily`, but not one entry of it could be evaluated.
   *
   * This is deliberately NOT the same as "no `daily`": an entry with no
   * `daily` is a 24-hour campaign (the discount runs whenever the promotion
   * does), while an entry whose every window failed to parse says nothing at
   * all about when it runs. Reading the second as "always" would turn a live
   * night-only campaign into a badge shown around the clock — the one
   * direction that overstates what the upstream said. A promotion carrying
   * this flag therefore never counts as running; the parse failure hides the
   * badge instead of doubling it.
   */
  dailyUnusable?: true;
}
/**
 * The upstream's own discounted price for a promotion, when it publishes one.
 *
 * This is what makes a "night discount" badge more than decoration: the badge
 * says the model is on offer, and this field says HOW MUCH less it costs during
 * the offer. The plugin used to drop it, so a model could wear a "night
 * discount" badge while still showing its full price — the card and the
 * composer readout then disagreed with what the user was actually charged.
 *
 * Shapes observed on the CN feed (2026-10-21, `docs/PROMO_BADGE.md`):
 *
 *   { discountedCredits: "0x", displayMode: "replace", factor: 0 }
 *
 * `discountedCredits` is a STRING with the unit glued on ("0x", "0.06x"), not
 * a number: `Number("0.06x")` is `NaN`, so it must be parsed, not coerced.
 * `factor` is a ratio the upstream sometimes supplies (0.545 = "55% of the
 * normal price"); it is used only when `discountedCredits` cannot be read, and
 * the two disagreeing means the string wins — it is the figure the user will
 * be charged.
 */
interface WorkBuddyPromoDiscount {
  /**
   * The multiplier the user pays during the promotion, e.g. `0` for free.
   *
   * Parsed from `discountedCredits` ("0x" / "0.06x" / "0.06"), or derived from
   * `factor` when only that is present. `undefined` when neither could be read.
   */
  multiplier?: number;
  /**
   * The upstream's display instruction — how the discounted figure relates to
   * the catalog one. BOTH spellings below are observed on the live CN feed
   * (2026-10-23, eight entries dumped from `/v3/config`):
   *
   *   `'replace'`      — show the discounted figure INSTEAD of the normal one.
   *                      Used by `hy3-free-trial-202608` (`"0x"`).
   *   `'strikethrough'` — the upstream's own client strike out the normal price
   *                      and print the discounted one. Used by
   *                      `glm-52-night-discount-202607` (`"0.50x"`),
   *                      `hy4-night-discount-daytime-badge-202609` (`"0.00x"`)
   *                      and `step-5-discount-daytime-badge-202610`.
   *
   * An earlier version accepted only `'replace'`, which silently dropped every
   * real CN discount except the hy3 trial — the price never moved while the
   * badge was lit (issue #120, second report). Both modes mean "the discounted
   * figure is what you pay"; they differ only in whether the old figure is also
   * shown on screen, which this plugin does not do either way (one number per
   * row), so both are honoured identically here.
   *
   * `undefined` means the entry carries a discount the upstream did not label.
   * That is NOT acted on: the field's absence says nothing about how to read
   * the figure, and guessing "replace" would change a price on a guess.
   */
  displayMode?: 'replace' | 'strikethrough';
}
/** The upstream's explanatory copy for the badge. */
interface WorkBuddyPromoHover {
  /** The Chinese wording. */
  textZh?: string;
  /** The English wording. */
  textEn?: string;
}
/** One upstream promotion or tier, resolved into the shape this plugin uses. */
interface WorkBuddyPromo {
  /** The upstream's id ("hy3-free-trial-202608"). */
  id: string;
  /** Which upstream list the entry came from. */
  source: 'promotion' | 'tier';
  /** The models the badge applies to. */
  modelIds: readonly string[];
  /** What the badge says and how it looks. */
  badge: WorkBuddyPromoBadge;
  /** The upstream's explanatory copy, when it publishes one. */
  hover?: WorkBuddyPromoHover;
  /** When the promotion runs, when it publishes that. */
  schedule?: WorkBuddyPromoSchedule;
  /**
   * The upstream's ordering weight: the higher the number, the more the
   * badge matters. Used to pick ONE badge per model when several apply.
   */
  priority: number;
  /**
   * The discounted price during the promotion, when the upstream publishes one.
   */
  discount?: WorkBuddyPromoDiscount;
}
//#endregion
//#region src/busy.d.ts
/**
 * WorkBuddy model load — the "繁忙程度" line the WorkBuddy client draws under a
 * model, read from the upstream's own probe and rendered next to the model name.
 *
 * WHY A SEPARATE REQUEST, AND WHY IT COSTS ALMOST NOTHING. Load is NOT part of
 * the model directory: `/v3/config` lists models and prices, and says nothing
 * about how busy each one is right now. The app asks a dedicated probe —
 * `POST /v2/chat/busy { models: [...] }` — and so does this plugin, exactly once
 * per model-picker refresh, batched at the upstream's own limit of 50 ids per
 * call. The probe is read-only and free (no credits, no account mutation):
 * measured 2026-10-21 on the CN gateway, HTTP 200 with
 *
 *   {"code":0,"msg":"OK","requestId":"…","data":[
 *     {"model":"hy3","busy_level":"busy"},
 *     {"model":"deepseek-v4.1-flash","busy_level":"congested"}]}
 *
 * IDENTICAL ON EVERY CN HOST AND UNDER EITHER CLIENT IDENTITY. `copilot.tencent.com`,
 * `www.workbuddy.cn` and `www.codebuddy.cn` answer byte-for-byte the same list,
 * and so do the CLI user agent (`CLI/2.63.2 CodeBuddy/2.63.2`) and the app's
 * product identity (`WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0`). Unlike
 * `/v3/config`, this endpoint is not channel-sensitive, so the plugin asks it as
 * the CLI agent it already is on the chat path — no product identity needed.
 *
 * THE GLOBAL GATEWAY DOES NOT HAVE IT (measured 2026-10-22, and the reason the
 * README says "CN only"). `www.workbuddy.ai` answers that same POST with
 * `404 {"error_msg":"404 Route Not Found"}`, and so do `/v3/chat/busy`,
 * `/v2/models/busy`, `/v2/chat/model/busy` and `/v1/chat/busy` under both POST
 * and GET — twelve path/method pairs, twelve 404s. The credential is fine: the
 * SAME token reads that gateway's `/v3/config` (200, 28 models), and none of
 * those models carries a field whose name mentions busy / load / queue / wait /
 * level / pressure. So this is not a wrong path, a wrong identity or a
 * permission problem — upstream never published the fact for that region. The
 * probe therefore fails there on every refresh; it is caught (see
 * `withBusyLevels` in `src/index.ts`), logged once, and the roster ships with
 * no levels, which the card renders as no badge. Deliberately NOT "fixed" by
 * inferring a level from latency or credits: a made-up load badge is worse than
 * no badge, and the plugin's whole rule here is to never state a fact the
 * upstream did not state.
 *
 * THE LEVELS ARE THE APP'S OWN ENUM, and anything outside it is `unknown`:
 * `idle` / `normal` / `busy` / `congested` / `unavailable`. The app's own words
 * (from its `im-channels` bundle, `chatInput.modelSelector.busy.*`) are
 * 空闲 / 轻微拥堵 / 极度拥堵 / 不可用; English reads Idle / Slightly congested /
 * Extremely congested / Unavailable.
 *
 * WHY THE LABELS LIVE HERE AND NOT IN THE UPSTREAM CLIENT. The probe returns a
 * machine level, never text: the same response is drawn differently by the app
 * (an icon for `congested`, a word for the rest), so the rendering decision
 * belongs with the renderer. This module keeps the words, the tone, and the
 * "which levels are worth drawing at all" rule in one place.
 *
 * NOTHING HERE IS PERSISTED. Load is a fact about THIS MINUTE: a cached level
 * that survives a restart is a lie, and the model directory is saved to disk
 * while a level must not be. So the level is attached to the catalog entry at
 * refresh time and nowhere else — see `attachBusyLevels` and `src/index.ts`.
 *
 * @module dsh-connect-workbuddy/busy
 */
/**
 * One model's load, in the upstream's vocabulary.
 *
 * `unknown` is the plugin's own value, not the upstream's: it is what an
 * unusable entry becomes (a missing level, a level outside the enum, a model the
 * probe did not answer for). It is deliberately distinct from `normal` — "we
 * were told nothing" must not be drawn as "all good".
 */
type WorkBuddyBusyLevel = 'idle' | 'normal' | 'busy' | 'congested' | 'unavailable' | 'unknown';
//#endregion
//#region src/upstream.d.ts
/** WorkBuddy region selected by the credential's login domain. */
type WorkBuddyRegion = 'cn' | 'global';
/** Reasoning capability as the upstream catalog declares it. */
interface WorkBuddyReasoning {
  supportedEfforts?: readonly string[];
  defaultEffort?: string;
  canDisableThinking?: boolean;
  /**
   * An OBSERVED refusal of the `off` tier for this model (issue #83).
   *
   * Never declared by the upstream: it is stamped from this plugin's own
   * refusal record, and it outlives the catalog that witnessed it so the card
   * can keep showing the badge after a refresh. `undefined` means "never
   * observed", which is not the same claim as "accepts".
   */
  refusesOff?: boolean;
}
/** One CLI-usable model, carrying everything the plugin card displays. */
interface WorkBuddyUpstreamModel {
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  /** Credit multiplier parsed from the upstream `credits` string. */
  creditMultiplier?: number;
  /**
   * Upstream's OWN image-input default, parsed from `supportsImages` with
   * `disabledMultimodal: true` as a veto. This is only a PRE-FILL for the
   * card's image checkboxes on "Refresh from WorkBuddy" (the refreshed draft
   * overwrites the saved image selection with the models advertising this):
   * it is not itself the runtime capability.
   *
   * The effective flag stays {@link multimodal}, stamped at runtime from the
   * user's saved `imageModelIds` — so a user can still uncheck an upstream-
   * advertised model, and the checked state only changes on an explicit
   * refresh/save.
   */
  supportsImages?: boolean;
  /**
   * Effective image-input support at runtime, decided by the saved
   * `imageModelIds` (which a model refresh pre-fills from {@link supportsImages}
   * but the user can edit before saving). Never inferred directly by the
   * catalog parser — see `withImageSelection` in `index.ts`.
   */
  multimodal?: boolean;
  reasoning?: WorkBuddyReasoning;
  descriptionZh?: string;
  descriptionEn?: string;
  supportsToolCall?: boolean;
  /**
   * The upstream's own promotion / tier badges that name THIS model.
   *
   * Not a field of the model entry: the upstream publishes the badges in
   * sibling arrays keyed by `modelIds` (`data.modelPromotions` /
   * `data.modelTiers`), inside the SAME `/v3/config` document that carries
   * the roster — so reading them costs no extra request.
   *
   * They ride along UNRESOLVED, and that is deliberate: a badge is a function
   * of the clock (the upstream's windows are wall-clock hours in a named
   * zone), so the entry that holds NOW is decided where the badge is drawn,
   * not where the document was read. See `src/promo.ts`.
   */
  promos?: readonly WorkBuddyPromo[];
  /**
   * How busy this model is RIGHT NOW, from the upstream's own probe
   * (`POST /v2/chat/busy`, see `src/busy.ts`).
   *
   * Deliberately NOT part of the catalog document, and deliberately not
   * persisted: the directory is a fact that survives a restart, a load level is
   * a fact about the minute it was measured. It is stamped onto the in-memory
   * catalog entry at refresh time and disappears with the process.
   */
  busyLevel?: WorkBuddyBusyLevel;
}
//#endregion
//#region src/catalog.d.ts
/** One model entry the adapter exposes. */
type WorkBuddyModelInfo = WorkBuddyUpstreamModel;
/**
 * Derive the runtime catalog from the last-refreshed directory plus the
 * user's selection. This is the single source of truth for what DSH exposes,
 * so saving only the selection is enough to rebuild it after a restart.
 *
 * An empty selection falls back to the whole directory: a plugin that has
 * never been configured must still serve models rather than nothing.
 */
type WorkBuddyContextBudget = number;
//#endregion
//#region src/cli-bridge/mount.d.ts
/**
 * The `cliBridge` settings as they arrive from the config schema.
 *
 * Every field is optional because the schema may hand over a partial object, and
 * a user who edits only one key must not have to restate the rest.
 */
interface CliBridgeSettings {
  enabled?: boolean;
  binary?: string;
  model?: string;
  permissionMode?: string;
  effort?: string;
  maxTurns?: number;
  timeoutSecs?: number;
  regionOrder?: string;
  workingDir?: string;
  allowedDirs?: string;
  appendSystemPrompt?: string;
  allowUnattended?: boolean;
  maxReplyChars?: number;
  injectResult?: boolean;
  sessionContinuity?: string;
  maxTurnsPerSessionHour?: number;
  maxTurnsPerHour?: number;
}
//#endregion
//#region src/status-paths.d.ts
/**
 * The two seats the credit readout can occupy (issue #62).
 *
 * `composer` is the composer row (`conversation.input.right`, rendered just
 * before the model picker); `stats` is
 * the ambient dock below the composer card (`conversation.composer.dock`),
 * beside the shell's own round/step/token pills. Named as a union rather than a
 * boolean because a third seat is plausible and `showAtTop: boolean` would have
 * to be migrated rather than extended.
 */
type WorkBuddyCreditPosition = 'composer' | 'stats';
//#endregion
//#region src/index.d.ts
/** One region's model directory and the user's selection within it. */
interface WorkBuddyRegionState {
  /**
   * Whether this region's provider is switched on. Opt-out: only an explicit
   * `false` disables it, so a config predating this switch keeps both providers
   * running. A disabled region is fully withdrawn from the harness — its adapter
   * route and its configurable-provider entry both hold zero routes, so it
   * disappears from DSH's model picker instead of lingering as an unselectable
   * row (see `syncRegionRegistration`).
   */
  enabled?: boolean;
  /**
   * Whether this region re-reads the upstream prices on a timer (opt-OUT).
   *
   * Absent means ON. See `regionStateConfig`'s declaration for why this one is
   * opt-out while every other background job here is opt-in: it is a free GET
   * that changes nothing but the numbers already on screen.
   */
  autoRefreshMultipliers?: boolean;
  /** How often that refresh runs, in hours. Absent means 6. */
  multiplierRefreshHours?: number;
  /**
   * Whether this region's credit balance shows at the DSH sidebar foot.
   *
   * Per-region, independently switched: WB CN and WB AI are separate accounts
   * on separate gateways, so a user holding only one of them must be able to
   * show exactly that one. Opt-out — an absent value reads as ON, so a config
   * written before this switch existed keeps whatever the default was.
   */
  showCreditsInMainUi?: boolean;
  /**
   * Whether this region uses the host's original compact composer (issue #577).
   * Absent means the enhanced composer, so every existing profile keeps its
   * current credit/account/model decorations until the user opts in.
   */
  compactComposer?: boolean;
  /**
   * Whether the composer pill shows its "· N 新模型" segment (opt-IN).
   *
   * Absent means OFF: "new" means first seen by this machine, so on a fresh
   * install the whole roster qualifies and the number means nothing.
   */
  showNewModelsInMainUi?: boolean;
  /**
   * Whether the local credit ledger records daily snapshots (opt-IN).
   *
   * Absent means OFF: writing a ledger is a new local side effect, and a config
   * that predates this switch must keep behaving exactly as before (no file is
   * created). Only an explicit `true` starts recording. The statistics tab
   * stays readable either way — it is a READ of whatever is already on disk.
   */
  creditLedger?: boolean;
  /**
   * Whether the model may call the image-generation tool here (opt-IN).
   *
   * Unlike the display opt-outs, an ABSENT value here means OFF. This switch
   * authorizes the model to spend real credits on its own, so an
   * upgrade — or a config whose value could not be read — must leave it off.
   */
  imageToolEnabled?: boolean;
  /**
   * Same opt-IN shape as `imageToolEnabled`, but for the video-generation tool
   * (`workbuddy_draw_video`). Absent means OFF, for the same reason: the model
   * decides to spend, so an upgrade must never hand out a spending capability.
   */
  videoToolEnabled?: boolean;
  /**
   * Which text-to-image model this region generates with (issue #241).
   *
   * Absent or `''` means "no choice" — the tool takes the catalog's first model
   * for that tag, so a config predating this field keeps its exact behaviour.
   * Set to `hunyuan-image-v3.0` to get output WITHOUT the "AI生成 WORKBUDD>"
   * watermark, at ~11.1 credits/image instead of ~6 and with a smaller maximum
   * size (2048 px edge, 1,048,576 px total).
   *
   * A free id rather than an enum, deliberately: the watermark-free model is not
   * in the upstream catalog (it is the official CLI's hard-coded fallback), and
   * a stale pick must degrade to "no choice" rather than fail a generation.
   */
  preferredImageModel?: string;
  /**
   * The video model the user pinned in the card, keyed by video tag
   * (`text-to-video` / `image-to-video`), value is a model id from this
   * region's own catalog.
   *
   * Per-REGION and per-TAG on purpose: the two modes can be served by different
   * models (a catalog may carry a text-to-video-only row), and model ids do not
   * cross regions (CN publishes `kling-video-v3` and `minimax-video-h3`,
   * international only `kling-video-v3`). Absent or stale is NOT an error: the
   * tool falls back to the first model of the group, because a preference the
   * catalog no longer carries must not fail a generation the user asked for.
   */
  preferredVideoModels?: Record<string, string>;
  /**
   * WHERE this region's credit readout sits (issue #62).
   *
   * Two seats, because the first one is not always available:
   *
   *   - `composer` — the composer row (`conversation.input.right`), shared
   *     with the shell's own controls. It is the closer, more glanceable seat,
   *     and it is the default so nothing moves for anyone who does not choose.
   *   - `stats` — the ambient dock below the composer card
   *     (`conversation.composer.dock`), where the shell renders its own
   *     round/step/token pills. That row is a LIST seat whose shipped occupant
   *     registers separately, so a third-party plugin that ALSO parks something
   *     in the composer row cannot crowd this readout out of existence.
   *
   * The report behind this (issue #62) was exactly that: with another plugin
   * installed, the readout vanished from the composer row. Making the seat a
   * choice is what keeps one plugin's presence from deciding another's.
   */
  creditPosition?: WorkBuddyCreditPosition;
  /** The last-refreshed directory for this region; what the card displays. */
  lastCatalog?: WorkBuddyModelInfo[];
  /** The user's selection in this region, as model ids. */
  enabledModelIds?: string[];
  /**
   * Model ids the user opted into image input for this region.
   *
   * Every id here is honoured. What the SAVED array cannot express is the
   * difference between "I looked at this model and unticked it" and "this model
   * did not exist when the list was last refreshed" — so the runtime also adds
   * a model this build's vendor table classifies as verified-multimodal, UNLESS
   * {@link imageSelectionExplicit} says the user has edited these boxes. See
   * `effectiveImageIds` (issue #168); the seed never rewrites this array.
   */
  imageModelIds?: string[];
  /**
   * Whether the image boxes have been edited by a human (issue #168).
   *
   * `imageModelIds` alone cannot distinguish a DECISION from a leftover refresh
   * snapshot: the array is written both by the card's save (a judgement) and by
   * a catalog refresh (what the roster said on that day). Without that
   * distinction a model the roster gained after the last refresh was stamped
   * `multimodal: false` purely by its ABSENCE, `workBuddyModelInput` answered
   * `['text']`, and the host refused the attachment with
   * `MODEL_DOES_NOT_SUPPORT_IMAGES` — 「这个模型不支持图片」 — for a model the
   * plugin's own table calls verified-multimodal.
   *
   * `false`/absent means "nobody has chosen yet, so the table may fill the gaps";
   * a card save sets `true`, after which this array is the whole answer — which
   * is what keeps an explicit UNTICK of a verified-multimodal model from being
   * silently re-ticked on the next read.
   */
  imageSelectionExplicit?: boolean;
  /**
   * Model ids whose `off` thinking level is offered (issue #34). Seeded from
   * the built-in rule (upstream declaration minus the models known to reject
   * `off`) when first read; the card's checkbox toggles membership.
   */
  offModelIds?: string[];
  /** Local DSH context budget per model in this region. */
  contextBudgets?: Record<string, WorkBuddyContextBudget>;
  /**
   * The thinking tier each model runs on when a caller names none (issue #179).
   *
   * Keyed by model id because the vocabularies disagree across one roster (see
   * `regionStateConfig`'s declaration of the same field). An ABSENT key follows
   * the model's own upstream `defaultEffort` — the runtime answer is computed by
   * `defaultEffortFor` in `src/default-effort.ts`, which is the only place that
   * decides, and which refuses to name a tier the model does not declare.
   */
  defaultThinkingEfforts?: Record<string, string>;
  /**
   * An alternative CN gateway host (issue #220).
   *
   * Only the CN region reads it; the international gateways follow the
   * credential's own brand domain and have no equivalent setting.
   *
   * EXISTS FOR ONE CASE: a corporate network that filters on the TLS
   * ClientHello's SNI. `copilot.tencent.com` is then reset before any HTTP is
   * sent (`ECONNRESET`, <100ms) while the WorkBuddy desktop app keeps working,
   * because the app reads a failover list from its own config and also uses
   * `wb.tencentbuddy.com`. Without this field the plugin is simply unusable on
   * such a network, and looks broken rather than filtered.
   *
   * The value is a HOST, validated against a closed allowlist by
   * `resolveCnGateway` (`src/cn-gateway.ts`) — never a free-form URL. That
   * allowlist is the security boundary, not a convenience: this base carries
   * `Authorization: Bearer <token>` on every CN request, so accepting an
   * arbitrary host would turn a settings file into a token-exfiltration
   * primitive. Empty/absent means the built-in gateway, i.e. the behaviour
   * before #220.
   */
  cnBase?: string;
  /** This region's account-pool preferences (opt-in; see {@link WorkBuddyPoolPreferences}). */
  pool?: WorkBuddyPoolPreferences;
}
/**
 * One region's account-pool preferences, as stored.
 *
 * Every field is a USER CHOICE, which is why the pool's measured facts are not
 * here: preferences are saved through the card's draft-and-discard path, and a
 * measurement living in the same slot would be rolled back by the next save.
 */
interface WorkBuddyPoolPreferences {
  /**
   * Whether the pool is active for this region — which now means the
   * FAILOVER switch, not a credit ranking.
   *
   * Opt-in: default false. While on, an eligible failed chat request is
   * retried against the other usable members of this region's pool, in order,
   * until one serves it or none is left (see `src/shim.ts`). While off the
   * plugin behaves exactly as it did before the pool existed: the account the
   * user selected serves every request, and a failure is reported as-is.
   *
   * It deliberately does NOT change the SAVED selection: while on, the pool
   * picks the serving account for every request (`applyPoolSelection` ranks
   * the usable members and sets a per-request override), but that override is
   * per-request borrowing — turning the pool off hands every request back to
   * the account the user chose, and the card can keep reporting who really
   * served. (An older version of this comment said the pool "does NOT change
   * which account serves NEXT", which was wrong the moment `applyPoolSelection`
   * started ranking on every request; what never changes is the saved choice.)
   */
  enabled?: boolean;
  /** CN only: stop failover on confirmed 6004 and coordinate across sessions. */
  cascadeGuard?: boolean;
  /** Opt in to one cancellable retry after a guarded cooldown (at most five hours). */
  autoWaitForReset?: boolean;
  /** Model id to test; `''` means auto-pick a free model from this region. */
  targetModelId?: string;
  /**
   * Per-account override of {@link targetModelId}, keyed by account id (#61).
   *
   * `6004` is an ACCOUNT × MODEL condition, so "can this account serve" has no
   * single answer: the reporter measured two accounts where one model answered
   * and another returned `429 / 6004` in the same second. The region-wide target
   * stays the default — this map only says "for THIS account, test THAT model",
   * which is what makes the pool's verdict match the model the user is actually
   * chatting with. An id that is no longer in the catalog is reported as stale
   * rather than replaced, so no credits are spent on a model nobody chose.
   */
  /**
   * How much input a probe sends, in tokens — the pool's biggest single knob.
   *
   * The upstream's rate limit (6004) fires on request SIZE, and the threshold
   * was measured to sit between 20k and 30k tokens. The probe has to be sized
   * near where the user's REAL conversations land: too small and it reports
   * "usable" while every long conversation is refused (the exact false positive
   * that made this knob necessary), too large and it costs real credit on every
   * batch AND excludes accounts that would have served the shorter requests the
   * user actually sends.
   *
   * A fixed value therefore cannot be right for everyone — the right size is a
   * property of the user's own traffic, which only they know. `undefined` keeps
   * the measured default ({@link DEFAULT_PROBE_INPUT_TOKENS}), so an existing
   * profile is unaffected.
   */
  probeInputTokens?: number;
  /**
   * The account ids checked into this region's pool.
   *
   * An EXPLICIT opt-in, and empty by default: the batch actions claim rewards
   * and spend credits on real accounts, so membership is the user's decision
   * rather than a consequence of which sign-ins happen to exist. Empty means
   * the pool covers nothing and both buttons stay disabled.
   */
  memberAccountIds?: string[];
  /**
   * Credit safety line (issue #376): an account whose last-read balance is below
   * this value is skipped at selection time, so it is not drained to the point
   * the upstream SMSs the user. `0`/absent disables it. Never inferred from a
   * failed balance read; a daily reset lifts it on the next snapshot.
   */
  creditFloor?: number;
  /**
   * Expiring-soon window (days): one-off credits expiring and personal monthly
   * allowances resetting within this many days count as at-risk and are spent
   * first in automatic pool ordering. `0` disables it; absent defaults to 3
   * (the former fixed 72 hours); capped at 365.
   */
  expiringSoonDays?: number;
  /**
   * The user's hand-ordered pool order, as a list of account ids.
   *
   * SEPARATE FROM MEMBERSHIP: this is purely a display/preference of what the
   * user wants the pool to prefer, and it is independent of which accounts are
   * checked in. An id here need not be in {@link memberAccountIds} — the
   * ranking only consults this order for accounts that are actually members,
   * and ids that are not listed simply sort last. Keeping them separate lets
   * the user reorder first and check accounts in later without the ordering
   * being destroyed by an unrelated membership edit (see `poolPreferencesOf`,
   * which must always carry this list through alongside membership). Ids that
   * no longer resolve to a listed account are dropped on transmit, never
   * silently merged into membership.
   */
  orderAccountIds?: string[];
  /**
   * Whether the plugin claims the daily check-in by itself (issue #191).
   *
   * OFF by default. Claiming a daily reward is a real WRITE on the user's
   * account, and this plugin deliberately shipped without an automatic
   * check-in so it would never make that decision on someone's behalf. The
   * reasoning still holds — what changed is that the user can now make that
   * decision once and have it honoured.
   *
   * Only the CN region has a check-in, so the card hides the switch elsewhere
   * and the runner refuses to start there.
   */
  autoCheckin?: boolean;
  /**
   * Whether the plugin redeems claimable streak tiers automatically (issue #286).
   *
   * OFF by default, like `autoCheckin`: a redeem is a real WRITE on the account.
   * Unlike check-in it is available in BOTH regions — the growth-streak endpoint
   * answers `code 0` in each. Only tiers the gateway marks `available` are ever
   * redeemed, so a repeat run writes nothing.
   */
  growthRedeem?: boolean;
  /**
   * Whether the plugin lights up "active today" through a console ACP session
   * (issue #286). OFF by default: one short model turn is sent PER account per
   * day, which spends a little credit. Idempotent — an already-active account
   * gets no session. Available in BOTH regions; it is the only growth reward the
   * international gateway still offers.
   */
  growthActivity?: boolean;
  /**
   * Whether the plugin advances domestic Buddy cat travel automatically
   * (issue #463).
   *
   * OFF by default, like the other reward switches: claiming a trip reward and
   * dispatching a new trip are real WRITES on the account. Only CN has the
   * Buddy travel module — the international gateway answers an empty data
   * object — so the card hides this switch elsewhere and the Host neither arms
   * a timer nor accepts the manual action for global.
   *
   * The first phase is only the travel state machine (claim / dispatch /
   * observe). It never adopts a Buddy, opens the energy blind box, or touches
   * a trip that is already in flight.
   */
  growthTravel?: boolean;
  /**
   * Whether the plugin refreshes this region's logins EARLY while they are close
   * to expiring.
   *
   * A PEER of the switches above, not a sub-option of any of them. Renewal
   * is about keeping an account usable, which is orthogonal to claiming a reward:
   * the background pass covers every renewable pool member — consumer AND
   * enterprise — and the on-use gate covers every renewable account in the
   * region. Desktop, imported, and unclassified legacy credentials stay
   * read-only.
   * It has its own clock so it keeps running on days when every reward was
   * already settled.
   *
   * OFF means no early refresh anywhere in this region; a truly expired
   * renewable login is still refreshed on demand when next needed. Opt-OUT
   * (absent means ON): a pass with nothing due is a local read, sends no
   * request and never spends credit.
   */
  refreshCredentials?: boolean;
}
/** Plugin configuration. */
interface Config {
  /**
   * Aggregate image request budget in MiB (#387). 0/absent keeps the route's
   * pinned-high defaults. Set to a measured safe cap (e.g. 5) when a local
   * gateway refuses large image-bearing requests before offload can fire.
   */
  imageRequestBudgetMiB?: number;
  /**
   * Opt in to serving the optional image/video tool guides as DSH runtime
   * skills (OFF by default).
   *
   * When on and the skills service registers the guide, the tool switches to a
   * slim description pointing at `workbuddy-draw-image` / `workbuddy-draw-video`.
   * Enable only on a host where the model can actually load runtime skills in
   * every Agent scope: scoped restrictions or a same-name shadow of the loading
   * tool cannot be observed from this plugin, so the capability is explicit and
   * owned by the operator. Off, or any registration failure, keeps the legacy
   * full description so the model still receives every rule.
   */
  runtimeSkillGuides?: boolean;
  /** Explicit WorkBuddy desktop auth-file path, overriding env and platform defaults. */
  authFile?: string;
  /**
   * @deprecated Legacy single-slot account selector from before the dual
   * provider split. It is attributed to whichever region the account actually
   * belongs to (resolved once at startup from the local account scan); new
   * writes go to {@link Config.accounts}.
   */
  accountId?: string;
  /**
   * Per-region account selections, keyed `cn` | `global`. Each region's tab
   * writes its own slot; tokens remain outside settings.
   */
  accounts?: Partial<Record<WorkBuddyRegion, string>>;
  /**
   * Per-region model state, keyed `cn` | `global`. The CN app and the
   * international WorkBuddy AI app expose different rosters, so each keeps its
   * own directory and selection and switching accounts never drops the other
   * region's picks.
   */
  regions?: Partial<Record<WorkBuddyRegion, WorkBuddyRegionState>>;
  /**
   * @deprecated Legacy single-slot fields from before the region split. They
   * predate international support and are read as the CN region's state when
   * `regions.cn` is absent; new writes go to `regions`.
   */
  lastCatalog?: WorkBuddyModelInfo[];
  /** @deprecated See {@link Config.lastCatalog}. */
  enabledModelIds?: string[];
  /** @deprecated See {@link Config.lastCatalog}. */
  imageModelIds?: string[];
  /** @deprecated See {@link Config.lastCatalog}. */
  contextBudgets?: Record<string, WorkBuddyContextBudget>;
  /**
   * The optional CLI route: let the locally signed-in CodeBuddy CLI do the work
   * in a separate agent instead of proxying the gateway.
   *
   * It is OFF by default and completely independent of the provider stacks, so a
   * config that never mentions it behaves exactly as before. This is a
   * client-fingerprint workaround, not an account one — see `cli-bridge/runner`.
   */
  cliBridge?: CliBridgeSettings;
  /**
   * 让 DSH 内置的 `web_search` 通过本插件登录的 WorkBuddy 账号检索（opt-IN）。
   *
   * 注册成一个新的 `ctx.web` 搜索 provider（id `dsh-connect-workbuddy-search`），
   * **不改写宿主的 `searchProvider` 配置**——用户在宿主的「网页搜索与获取」
   * 设置页把搜索提供方选成「WorkBuddy（本插件登录态）」才生效。这样与任何
   * 第三方搜索插件零冲突：id 不同、patch 不碰、开关关着时连 provider 都不注册。
   *
   * 默认关闭。开启时按用户当前选中的账号检索（按 `llmProvider` 选区），
   * token 失效时走凭据库的 owner 闸门：可续期来源刷新并写回本插件 vault，
   * 桌面来源只重读桌面文件，导入来源只读报错。绝不写桌面 App 的凭据文件。
   */
  webSearch?: {
    /** 是否注册这个 provider。absent / false 都不注册。 */
    enabled?: boolean;
    /** 走慢速综述路径（带引用、10–60 秒），默认 false 走约 1 秒的结构化摘要。 */
    agentic?: boolean;
    /** 综述回传上限字符，0 = 不截断；默认 30000。 */
    maxContentChars?: number;
  };
  /**
   * Put the WorkBuddy panel in the DSH sidebar (opt-IN, PR #188).
   *
   * OFF by default, like every other optional surface this plugin adds: the
   * panel claims a GLOBAL seat (`sidebar.panellist` row + `main` page) that
   * every bundle shares, so switching it on is a decision about the user's
   * whole sidebar rather than a preference about this card. An absent value
   * therefore reads as off, and an upgrade must never re-arrange a sidebar
   * nobody asked to change.
   *
   * The settings card is unaffected either way: this only adds a second door to
   * the same content, and the Plugins page keeps the first one.
   */
  sidebarPanel?: boolean;
  /**
   * When scanned messages are perturbed with invisible characters.
   *
   * `failure` (default) learns from a successful channel-gate rescue and starts
   * later requests with the learned form; `always` starts every request with
   * the dense form for a gateway whose plain attempt is a guaranteed refusal;
   * `off` keeps only the post-failure rescue ladder.
   */
  channelPerturbation?: 'off' | 'failure' | 'always';
  /**
   * 出站身份档位（`docs/DEVICE-IDENTITY-AUDIT.md` 的 P1）。
   *
   * `balanced`（默认）让每一条出站请求说同一种话：`X-Product` / `X-IDE-Name` /
   * `X-IDE-Type` 同值 `WorkBuddy`，加 `X-Agent-Purpose`、`X-CodeBuddy-Request`、
   * `Accept-Language`、`X-Root-Request-ID`，以及按账号派生的一对
   * `X-Machine-ID` / `X-Session-ID`；billing 域补齐 UA / Origin / Referer。
   *
   * `conservative` 逐字节还原 5.16.0：**连 `X-Product: SaaS` 这个改名前的值也还原**，
   * 因为"回退了但没完全回退"会造出第三个从未上线过的形状，排查时最误导人。
   *
   * 为什么默认已经是 `balanced`：P0.5 的对照实验（2026-10-31）证实这组头有效。
   * 留这一档不是为了默认值，是为了让"某台机器上某个账号忽然不行了"能先换档排除，
   * 而不必先回滚一个版本。
   */
  wireProfile?: 'conservative' | 'balanced';
  /**
   * Global `/v3/config` catalog strategy (issue #528). `desktop` (default)
   * uses the installed WorkBuddy AI 5.13.x UA and its strict `agents[cli].models`
   * roster, de-duplicated by display name, with the CLI document as a settled-
   * price overlay. `legacy` restores the older two-channel merge for rollback.
   */
  globalCatalogMode?: 'desktop' | 'legacy';
  /**
   * How often the card refreshes its account table, in milliseconds.
   *
   * One of 60000 / 300000 / 600000 / 1800000 / 3600000; absent reads as 5
   * minutes. This is the setting that decides the plugin's upstream request
   * volume (one credits read plus one check-in read per pooled account, per
   * refresh), and the composer account panel follows it.
   */
  pollIntervalMs?: number;
  /**
   * SDK 功能的**总开关**（默认开）。
   *
   * 关掉之后：不发现 SDK 目录、不起取 token 的子进程、不后台预热——真实值档因此
   * 永远取不到 token。这是"我根本不想让这个插件碰桌面端的原生模块"的那条退路：
   * 在此之前这项能力是无条件启动的，一个只想用虚拟值档的人也照样每 10 分钟付一次
   * 子进程与一次风控取数。
   *
   * 与「取不到真实设备时退回虚拟值」不是一回事：那个管**取不到时怎么办**（落在设备
   * 设置文件里），这个管**要不要去取**。两者都关时真实值档零设备头；总开关关而回退
   * 开时，退到虚拟值。
   *
   * 关掉不影响虚拟值档：派生值全靠本机盐，与 SDK 无关。
   */
  deviceSdkEnabled?: boolean;
  /**
   * 外部设备 token（`docs/DEVICE-IDENTITY-AUDIT.md` 的 P2）。
   *
   * 只收**文件**，不收内联字符串：token 是分钟级过期的，写在配置里的值十分钟后
   * 就是死值，只能靠人改配置——那条路只在一次性排障里成立。文件可以由 A 自己的
   * `.turing_token_cache.json`、一个 cron 或任何脚本刷新，插件按 `ttlMs` 重读。
   *
   * 文件支持两种形状：裸 token，或 A 的 `{"token":"v3:…","ts":…}` 信封。上限
   * 4 KB（A 实测 1210 字符，B 的 1 KB 上限会把它误杀成"没配"）。
   *
   * 读不到时**不发送该头**并记一条 warn，绝不回退成临时造一个 token。只在
   * `wireProfile: 'balanced'` 下生效——`conservative` 的契约是逐字节等于 5.16.0。
   */
  deviceToken?: {
    /**
     * token 文件的绝对路径（支持 `~`）。空 = 不启用。
     *
     * 指向 A 的缓存文件即可直接复用它的设备身份，不需要额外脚本。
     */
    file?: string;
    /** 重读周期，默认 5 分钟。token 本身约 10 分钟过期。 */
    ttlMs?: number;
  };
  /**
   * Adopt the official client's usage-page identity on chat requests (issue #132).
   *
   * 2026-10-31（P1）：`X-IDE-*` 从这里搬到了 {@link Config.wireProfile} 的
   * `balanced` 档（它属于"客户端是谁"，而那一层现在整体统一）。这条开关**现在
   * 只管 id 的格式**：把会话身份三连换成官方客户端用的 32 位十六进制 UUIDv7，并
   * 补一个镜像消息 id 的 `X-Request-ID`。Off by default：它是 reporter 测的、
   * 本插件未复现的显示对齐，不该成为某个账号开始失败的理由。
   */
  usageIdentity?: boolean;
  /**
   * 会话 id 稳定化 A/B 开关，默认关；详见配置项 description 与 upstream.ts。
   * 开启后只固定 X-Conversation-ID，其余三件套仍每请求现生成。
   */
  stableConversationId?: boolean;
  /**
   * Route B (opt-in): derive the upstream `X-Conversation-ID` from the HOST
   * session id instead of the request prefix. The session id travels from the
   * host through pi-ai to the loopback shim as session-affinity HEADERS, and the
   * shim/upstream turn it into a domain-separated digest — the real session id
   * never leaves the process. OFF by default; independent of route A. See
   * `docs/ROUTE-B-SESSION-ID.md`. No upstream mechanism is asserted.
   */
  sessionConversationId?: boolean;
  /**
   * Move the harness's injected context above the real prompt (issue #132).
   *
   * The WorkBuddy usage page records the last `user` message as the request
   * text, and DSH appends its runtime context after the user's prompt — so the
   * usage column shows the injected block instead of what the user typed. The
   * reorder is order-only and matches only the harness's own injected prefixes.
   *
   * Off by default: it changes the message order the upstream counts, so it is
   * an explicit opt-in rather than a silent change on upgrade.
   */
  keepPromptLast?: boolean;
  /**
   * Extra literal prefixes (issue #133) treated like the harness's injected
   * context markers when `keepPromptLast` is on, for injected blocks a
   * companion plugin produces that the built-in list does not recognize. Each
   * entry is matched literally at the start of a trailing `user` message.
   */
  extraInjectedPrefixes?: string[];
  /**
   * Drop foreign thinking blocks pi-ai would publish as prose (issue #147).
   *
   * When a session moves between providers, `dsh-llm-pi-ai` rebuilds the other
   * provider's assistant turns with `api: 'dsh-foreign'`, and pi-ai's
   * `isSameModel` then fails — so up to pi-ai 1.2 it did not DROP their
   * `thinking` blocks, it rewrote each one to plain `text`. The other model's
   * working notes therefore arrived as this turn's answer, and the model copied
   * that shape on every later turn. (pi-ai 1.3 discards such a block instead,
   * which is the same outcome this switch produces — see the note on
   * `dropForeignThinking` in `adapter.ts` for why the repair still runs
   * unconditionally.)
   *
   * On, those blocks are removed from the request instead: they carry no
   * `thinkingSignature` (the host builds them without one), so they could never
   * be replayed as reasoning anyway — their only possible contribution to the
   * wire was the prose they turned into. Text blocks and tool calls are
   * untouched, and so is every message's identity.
   *
   * OFF by default: it changes bytes the upstream counts, so it is an explicit
   * opt-in on the same rule as {@link Config.usageIdentity}.
   */
  dropForeignThinking?: boolean;
  /**
   * Strip every historical thinking block from the request (issue #213).
   *
   * A reasoning REDACTION rather than a repair: the channel gate scans the text
   * we send, and past reasoning rides along as `reasoning_content` whenever a
   * block carries a signature. Costs the model its own earlier reasoning, so it
   * is off unless the user says otherwise.
   */
  dropAllThinking?: boolean;
  /**
   * Move the host's session-title request onto the hidden lightweight model
   * (issues #132/#133). Off by default: it is a real upstream request either
   * way, and the rewrite changes which bucket it is billed against.
   */
  sessionTitle?: {
    /**
     * Whether title requests are re-pointed at {@link sessionTitle.model}.
     * The host still fires the request exactly once per new session; the
     * reporter measured the lightweight model at 0 credits for these calls
     * (request volume still counts, and the evidence is reporter-level, not
     * reproduced by this plugin).
     */
    enabled?: boolean;
    /**
     * Target model for the rewritten title request. Defaults to `wb-lite`,
     * the hidden model the reporter measured; configurable in case the id
     * changes or a region exposes a different one.
     */
    model?: string;
  };
  /**
   * 被网关渠道校验拦截（`channel_reject` / 11128）之后自动再发一次「继续」，
   * 可选、有上限。默认关闭。
   *
   * 这条失败**不换号也不重试**（`isFailoverWorthy` 刻意把它排除在外：网关匹配的
   * 是消息开头，换账号只会每个账号白烧一次请求），所以这一轮就此结束，用户看到的
   * 是「本轮运行失败400: … 被网关的渠道校验拦截 …」。固定指纹由 `prepareChatBody`
   * 的按句改词处理；这条开关只是**最后兜底**：只有被拒内容刚好随轮次变化的窄情况
   * 才可能靠新回合碰过去。固定 system 指纹每轮相同，重发也救不了（#163 实测）。
   *
   * 默认关闭的理由与 {@link Config.usageIdentity} 相同：它会在用户没有发消息的
   * 情况下花掉真实请求，属于必须显式授权的开销。上限默认 1 次：1 次救不了，3 次也
   * 救不了，旧默认 3 只会把同一个 400 付三遍。
   */
  channelRejectContinue?: {
    /**
     * 是否启用自动续发。只有显式 `true` 才算开启。
     */
    enabled?: boolean;
    /**
     * 连续自动续发的次数上限（默认 1，夹在 1..10）。
     *
     * 「连续」是关键：一次成功回合、或者用户自己发了一条消息，计数立刻清零。
     * 所以上限拦的是「一直过不去就一直试」，而不是这个会话一生的总次数。
     */
    maxConsecutive?: number;
    /**
     * 续发时发送的文本，默认「继续」。
     */
    text?: string;
  };
  /**
   * 部署方为插件自身路由声明的可信 authority（issue #261）。默认空，见下方
   * schema 的说明：反代后面 DSH 绑回环、Host 是公网地址，插件的 Host/Origin
   * 闸门会全部 403；加一条白名单让宿主与插件对同一个 Host 的判定一致。
   * 元素是裸 `host[:port]`，在挂载时逐条校验；请求时读取，改动无需重载。
   */
  trustedHosts?: string[];
}
declare const Config: z<Config>;
/**
 * Start both regions' loopback endpoints, register the `workbuddy` (CN) and
 * `workbuddy-global` (international) providers, and refresh each region's
 * model catalog from the upstream once that region's credentials allow it.
 * The static fallback catalogs serve from the first moment, so an offline
 * upstream never leaves a provider empty.
 */
declare function apply$1(ctx: Context, config: Config): void;
//#endregion
//#region src/acp.d.ts
declare const name = "dsh-connect-workbuddy";
/** ACP 桥没有桌面端的 settings 服务，配置卡片由桌面端单独注入。 */
declare const inject: string[];
declare const apply: typeof apply$1;
//#endregion
export { type Config, apply, inject, name };