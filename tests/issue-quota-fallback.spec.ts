/**
 * 免费额度用完后的「自动切换模型」选项（用户主动开启，默认关闭）。
 *
 * 这里钉住两条边界：
 *  1. 只有池内所有账号都撞到免费额度上限（soft_rate / 6004）才允许换模型重试一次；
 *     model_busy（14003）、积分耗尽、策略拒绝都不得触发，否则会把真问题伪装成「已切换」。
 *  2. 开关和目标模型按区域持久化，且缺省一律读作「关 / 未选」，升级旧配置不会偷偷换模型。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { workbuddyAccountId } from '../src/auth.ts'
import type { WorkBuddyCredential, WorkBuddyCredentialStore } from '../src/auth.ts'
import { WorkBuddyCatalog } from '../src/catalog.ts'
import { createWorkBuddyShim } from '../src/shim.ts'
import type { WorkBuddyShim } from '../src/shim.ts'
import {
  nextRegionQuotaFallbackEnabled,
  nextRegionQuotaFallbackModelId,
  regionQuotaFallbackEnabledOf,
  regionQuotaFallbackModelIdOf,
} from '../src/status-paths.ts'
import type { WorkBuddyChatResult, WorkBuddyUpstreamClient } from '../src/upstream.ts'
import { withModelId } from '../src/upstream.ts'

let shim: WorkBuddyShim | undefined
let resetFallbackNotices: (() => void) | undefined
afterEach(async () => { await shim?.close(); shim = undefined; resetFallbackNotices?.(); resetFallbackNotices = undefined })

function credentialFor(uin: string): WorkBuddyCredential {
  return {
    accessToken: `access-${uin}`,
    refreshToken: `refresh-${uin}`,
    expiresAtMs: Date.now() + 86_400_000,
    domain: 'www.codebuddy.cn',
    uid: `uid-${uin}`,
    uin,
    source: 'desktop',
    filePath: `/tmp/auth-${uin}.info`,
  }
}

const SELECTED = credentialFor('selected')
const SELECTED_ID = workbuddyAccountId(SELECTED)

function storeWith(): WorkBuddyCredentialStore {
  return {
    resolve: async () => SELECTED,
    credentialFor: async (accountId: string) => accountId === SELECTED_ID ? SELECTED : undefined,
  } as unknown as WorkBuddyCredentialStore
}

function mount(options: {
  chatStream: (credential: WorkBuddyCredential, body: string) => Promise<WorkBuddyChatResult>
  quotaFallbackModel?: () => string | undefined
  quotaFallbackLabel?: (modelId: string) => string | undefined
  onQuotaFallback?: (modelId: string) => void
  onQuotaFallbackWithSession?: (modelId: string, sessionId?: string) => void
  onQuotaFallbackReset?: (register: () => void) => void
}): WorkBuddyShim {
  const client = {
    chatStream: async (credential: WorkBuddyCredential, body: string) => await options.chatStream(credential, body),
  } as unknown as WorkBuddyUpstreamClient
  return createWorkBuddyShim({
    store: storeWith(),
    client,
    catalog: new WorkBuddyCatalog(),
    ...options.quotaFallbackModel === undefined ? {} : { quotaFallbackModel: options.quotaFallbackModel },
    ...options.quotaFallbackLabel === undefined ? {} : { quotaFallbackLabel: options.quotaFallbackLabel },
    ...options.onQuotaFallback === undefined ? {} : { onQuotaFallback: options.onQuotaFallback },
    ...options.onQuotaFallbackWithSession === undefined ? {} : { onQuotaFallback: options.onQuotaFallbackWithSession },
    onQuotaFallbackReset: register => {
      resetFallbackNotices = register
      options.onQuotaFallbackReset?.(register)
    },
  })
}

async function chat(
  instance: WorkBuddyShim,
  body: string,
  headers: Record<string, string> = {},
): Promise<{ status: number, body: string }> {
  await instance.ready
  const response = await fetch(`${instance.baseUrl()}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${instance.token()}`, ...headers },
    body,
  })
  return { status: response.status, body: await response.text() }
}

function ok(): WorkBuddyChatResult {
  return {
    ok: true,
    response: new Response(
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n',
      { status: 200 },
    ),
  }
}

const SOFT_RATE: WorkBuddyChatResult = {
  ok: false,
  status: 429,
  kind: 'soft_rate',
  message: '{"code":6004,"msg":"您的使用量已超出频率限制"}',
}

const MODEL_BUSY: WorkBuddyChatResult = {
  ok: false,
  status: 429,
  kind: 'model_busy',
  message: '{"code":14003,"msg":"too many requests"}',
}

describe('withModelId', () => {
  it('replaces only the model field of a prepared request body', () => {
    const body = JSON.stringify({ model: 'hy4flash-free', messages: [{ role: 'user', content: 'hi' }], stream: true })
    expect(JSON.parse(withModelId(body, 'hy4-flash') ?? '{}')).toEqual({
      model: 'hy4-flash',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    })
  })

  it('returns undefined for a non-object or malformed body', () => {
    expect(withModelId('not json', 'hy4-flash')).toBeUndefined()
    expect(withModelId('[]', 'hy4-flash')).toBeUndefined()
    expect(withModelId('null', 'hy4-flash')).toBeUndefined()
  })
})

describe('region quota fallback settings', () => {
  it('absent / false reads as OFF, and a malformed model id reads as no choice', () => {
    expect(regionQuotaFallbackEnabledOf({}, 'cn')).toBe(false)
    expect(regionQuotaFallbackEnabledOf({ regions: { cn: { quotaFallbackEnabled: 1 } } }, 'cn')).toBe(false)
    expect(regionQuotaFallbackModelIdOf({ regions: { cn: { quotaFallbackModelId: 7 } } }, 'cn')).toBe('')
    expect(regionQuotaFallbackModelIdOf({ regions: { cn: { quotaFallbackModelId: 'hy4-flash' } } }, 'global')).toBe('')
  })

  it('writes are per region and preserve sibling settings', () => {
    const value = {
      regions: {
        cn: { enabled: true, imageToolEnabled: true },
        global: { enabled: false },
      },
    }
    const enabled = nextRegionQuotaFallbackEnabled(value, 'cn', true) as any
    expect(enabled.cn.quotaFallbackEnabled).toBe(true)
    expect(enabled.cn.imageToolEnabled).toBe(true)
    expect(enabled.global.quotaFallbackEnabled).toBeUndefined()
    const picked = nextRegionQuotaFallbackModelId(enabled, 'cn', 'hy4-flash') as any
    expect(regionQuotaFallbackModelIdOf({ regions: picked }, 'cn')).toBe('hy4-flash')
    expect(regionQuotaFallbackEnabledOf({ regions: picked }, 'cn')).toBe(true)
    expect((nextRegionQuotaFallbackEnabled(picked, 'cn', false) as any).cn.quotaFallbackEnabled).toBe(false)
    expect((nextRegionQuotaFallbackModelId(picked, 'cn', undefined) as any).cn.quotaFallbackModelId).toBe('')
  })
})

describe('shim free-quota model fallback', () => {
  const body = JSON.stringify({ model: 'hy4flash-free', messages: [{ role: 'user', content: 'hi' }] })

  it('retries once with the user-picked model after the pool hits soft_rate, and labels the notice', async () => {
    const seen: string[] = []
    shim = mount({
      chatStream: async (_credential, raw) => {
        seen.push((JSON.parse(raw) as { model: string }).model)
        return seen.length === 1 ? SOFT_RATE : ok()
      },
      quotaFallbackModel: () => 'hy4-flash',
    })
    const result = await chat(shim, body)
    expect(result.status).toBe(200)
    expect(seen).toEqual(['hy4flash-free', 'hy4-flash'])
    expect(result.body).toContain('免费额度已用完，已自动切换至 hy4-flash')
  })

  it('uses the readable label and fires onQuotaFallback only when the fallback succeeds', async () => {
    const seen: string[] = []
    const notified: string[] = []
    shim = mount({
      chatStream: async (_credential, raw) => {
        seen.push((JSON.parse(raw) as { model: string }).model)
        return seen.length === 1 ? SOFT_RATE : ok()
      },
      quotaFallbackModel: () => 'hy4.1-flash-paid',
      quotaFallbackLabel: () => 'Hy4.1 flash（0.03×）',
      onQuotaFallback: modelId => notified.push(modelId),
    })
    const result = await chat(shim, body)
    expect(result.body).toContain('已自动切换至 Hy4.1 flash（0.03×） 回答')
    expect(notified).toEqual(['hy4.1-flash-paid'])
  })

  it('does not fire onQuotaFallback when the fallback target also refuses', async () => {
    const notified: string[] = []
    shim = mount({
      chatStream: async () => SOFT_RATE,
      quotaFallbackModel: () => 'hy4.1-flash-paid',
      onQuotaFallback: modelId => notified.push(modelId),
    })
    const result = await chat(shim, body)
    expect(result.status).toBe(429)
    expect(notified).toEqual([])
  })

  it('stays inert when the switch is off or no target model was chosen', async () => {
    let calls = 0
    shim = mount({
      chatStream: async () => { calls += 1; return SOFT_RATE },
      quotaFallbackModel: () => undefined,
    })
    const result = await chat(shim, body)
    expect(calls).toBe(1)
    expect(result.status).toBe(429)
    expect(result.body).not.toContain('已自动切换')
  })

  it('never switches on model_busy (14003) — only on free-quota exhaustion', async () => {
    let calls = 0
    shim = mount({
      chatStream: async () => { calls += 1; return MODEL_BUSY },
      quotaFallbackModel: () => 'hy4-flash',
    })
    const result = await chat(shim, body)
    expect(calls).toBe(1)
    expect(result.status).toBe(429)
    expect(result.body).not.toContain('已自动切换')
  })

  it('does not retry a second model if the fallback target also refuses', async () => {
    const seen: string[] = []
    shim = mount({
      chatStream: async (_credential, raw) => {
        seen.push((JSON.parse(raw) as { model: string }).model)
        return SOFT_RATE
      },
      quotaFallbackModel: () => 'hy4-flash',
    })
    const result = await chat(shim, body)
    expect(seen).toEqual(['hy4flash-free', 'hy4-flash'])
    expect(result.status).toBe(429)
  })

  it('passes the host session id to onQuotaFallback without forwarding it upstream', async () => {
    const seen: string[] = []
    const notified: Array<[string, string | undefined]> = []
    shim = mount({
      chatStream: async (_credential, raw) => {
        seen.push(raw)
        return seen.length === 1 ? SOFT_RATE : ok()
      },
      quotaFallbackModel: () => 'hy4.1-flash-paid',
      onQuotaFallbackWithSession: (modelId, sessionId) => { notified.push([modelId, sessionId]) },
    })
    const result = await chat(shim, body, { 'x-session-affinity': 'session-abc-123' })
    expect(result.status).toBe(200)
    expect(notified).toEqual([['hy4.1-flash-paid', 'session-abc-123']])
    expect(seen[1]).not.toContain('session-abc-123')
  })

  it('shows the fallback notice only once per session during a short burst', async () => {
    let calls = 0
    shim = mount({
      chatStream: async () => {
        calls += 1
        return calls % 2 === 1 ? SOFT_RATE : ok()
      },
      quotaFallbackModel: () => 'hy4.1-flash-paid',
    })
    const headers = { 'x-session-affinity': 'session-dedupe-1' }
    const first = await chat(shim, body, headers)
    const second = await chat(shim, body, headers)
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(first.body).toContain('已自动切换')
    expect(second.body).not.toContain('已自动切换')
  })

  it('mutes repeated notices without session headers until the host resets on free-quota return', async () => {
    let calls = 0
    let reset: (() => void) | undefined
    shim = mount({
      chatStream: async () => {
        calls += 1
        return calls % 2 === 1 ? SOFT_RATE : ok()
      },
      quotaFallbackModel: () => 'hy4.1-flash-paid',
      onQuotaFallbackReset: register => { reset = register },
    })
    const first = await chat(shim, body)
    const second = await chat(shim, body)
    expect(first.body).toContain('已自动切换')
    expect(second.body).not.toContain('已自动切换')
    expect(reset).toBeTypeOf('function')
    reset?.()
    const third = await chat(shim, body)
    expect(third.body).toContain('已自动切换')
  })
})
