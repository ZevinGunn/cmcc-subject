import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createPanelReader, pollWhileVisible } from '../v2/lib/panelRequests'
import { notifyWorkspaceAccountsChanged, onWorkspaceAccountsChanged, verifyWorkspaceAccount, workspaceRequest } from '../v2/lib/workspaceApi'

function mockWorkspaceWindow(t: TestContext, options: object) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const page = Object.assign(new EventTarget(), { location: new URL('https://example.invalid/?link=test') }, options)
  Object.defineProperty(globalThis, 'window', { value: page, configurable: true })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else Reflect.deleteProperty(globalThis, 'window')
  })
  return page
}

test('工作台账号写入后本页和其他标签各收一次无凭据的共享信号，预览、查询和被拒绝的请求不通知', async t => {
  const signals: unknown[] = []
  const channels = new Set<Channel>()
  class Channel {
    onmessage?: (event: { data: unknown }) => void
    constructor(readonly name: string) { channels.add(this) }
    postMessage(data: unknown) {
      signals.push(data)
      for (const peer of channels) if (peer !== this && peer.name === this.name) peer.onmessage?.({ data })
    }
    close() { channels.delete(this) }
  }
  mockWorkspaceWindow(t, { BroadcastChannel: Channel })
  const account = { id: 'a', phoneMasked: '130****0000', credentialKind: 'mobile_cache', revision: 2 }
  const calls: { path: string; body: BodyInit | null | undefined }[] = []
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    calls.push({ path, body: init.body })
    if (path.includes('/denied/')) return Response.json({ ok: false, message: '拒绝' }, { status: 403 })
    return Response.json({ ok: true, data: { account, verification: { ok: false } } })
  })
  let local = 0, other = 0
  const stop = onWorkspaceAccountsChanged(() => local++)
  const embedded = new Channel('shared-app-accounts')
  embedded.postMessage({ type: 'other' })
  assert.equal(local, 0)
  embedded.postMessage({ type: 'accounts-changed' })
  assert.equal(local, 1)
  embedded.close()
  local = 0
  signals.length = 0
  const unsubscribe = onWorkspaceAccountsChanged(() => other++)
  await workspaceRequest('/accounts')
  await workspaceRequest('/accounts/import-har/preview', 'POST')
  await workspaceRequest('/auth/sms', 'POST')
  await workspaceRequest('/lingxi/campaign/read', 'POST')
  await assert.rejects(workspaceRequest('/accounts/denied/refresh', 'POST'), /拒绝/)
  assert.equal(signals.length, 0)
  for (const route of ['/accounts/import-har', '/auth/login', '/accounts/link']) {
    await workspaceRequest(route, 'POST', { account })
  }
  assert.equal((await verifyWorkspaceAccount(account)).verification.ok, false)
  assert.deepEqual(calls[calls.length - 1], {
    path: '/api/workspace/v1/accounts/a/refresh?publicLinkId=test',
    body: JSON.stringify({ verifyMobileSession: true, revision: 2 }),
  })
  unsubscribe()
  await workspaceRequest('/accounts/a', 'DELETE')
  await workspaceRequest('/number-pool/b', 'DELETE')
  stop()
  assert.equal(calls.length, 11)
  assert.deepEqual(signals, Array(6).fill({ type: 'accounts-changed' }))
  assert.deepEqual([local, other, channels.size], [6, 4, 0])
})

test('不支持广播时本页立即刷新，其他标签仅响应空值写入，禁用存储不影响请求', async t => {
  const writes: [string, string | null][] = []
  const page = mockWorkspaceWindow(t, { localStorage: {
    setItem(key: string, value: string) { writes.push([key, value]) },
    removeItem(key: string) { writes.push([key, null]) },
  } })
  let count = 0
  const stop = onWorkspaceAccountsChanged(() => count++)
  notifyWorkspaceAccountsChanged()
  assert.equal(count, 1)
  assert.deepEqual(writes, [['cmcc:workspace-accounts-changed', ''], ['cmcc:workspace-accounts-changed', null]])
  for (const [key, newValue] of writes) page.dispatchEvent(Object.assign(new Event('storage'), { key, newValue }))
  assert.equal(count, 2)
  Object.defineProperty(page, 'localStorage', { get() { throw new Error('不可用') } })
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, data: { removed: true } }))
  assert.deepEqual(await workspaceRequest('/accounts/a', 'DELETE'), { removed: true })
  stop()
  notifyWorkspaceAccountsChanged()
  assert.equal(count, 3)
})

function fixture() {
  const renders: string[] = []
  const errors: unknown[] = []
  const loading: boolean[] = []
  const pending: { resolve: (value: string) => void; reject: (error: Error) => void }[] = []
  const reader = createPanelReader(() => new Promise<string>((resolve, reject) => {
    pending.push({ resolve, reject })
  }), {
    success: value => renders.push(value),
    failure: error => errors.push(error),
    loading: busy => loading.push(busy),
  })
  return { reader, pending, renders, errors, loading }
}

test('首次加载、切页、手动刷新和轮询并发时共用在途请求', async () => {
  const { reader, pending, loading, renders } = fixture()
  const initial = reader.refresh('enter')
  assert.equal(reader.refresh('enter'), initial)
  assert.equal(reader.refresh('poll'), initial)
  assert.equal(reader.refresh(), initial)
  await Promise.resolve()
  assert.equal(pending.length, 1)
  pending[0].resolve('初始')
  await initial
  assert.deepEqual(loading, [true, false])
  assert.deepEqual(renders, ['初始'])
})

test('返回页面先用已加载结果，手动刷新直接取新，30 秒后再进入后台更新', async t => {
  t.mock.timers.enable({ apis: ['Date'] })
  const { reader, pending, renders, loading } = fixture()
  const initial = reader.refresh('enter')
  await Promise.resolve()
  pending[0].resolve('首次')
  await initial
  const forced = reader.refresh()
  await Promise.resolve()
  pending[1].resolve('刷新')
  await forced
  t.mock.timers.tick(29_999)
  await reader.refresh('enter')
  assert.equal(pending.length, 2)
  t.mock.timers.tick(1)
  const stale = reader.refresh('enter')
  await Promise.resolve()
  pending[2].resolve('最新')
  await stale
  assert.deepEqual(renders, ['首次', '刷新', '最新'])
  assert.equal(loading.filter(Boolean).length, 2, '已有结果后台更新时不显示整页加载')
})

test('更新后慢到的旧请求不能覆盖新值或提前清除加载状态', async () => {
  const { reader, pending, loading, renders } = fixture()
  const old = reader.refresh()
  assert.equal(reader.invalidate(), true)
  const latest = reader.refresh()
  await Promise.resolve()
  pending[0].resolve('旧')
  await old
  assert.deepEqual(renders, [])
  assert.equal(loading.at(-1), true)
  assert.equal(reader.refresh(), latest)
  pending[1].resolve('新')
  await latest
  assert.deepEqual(renders, ['新'])
  assert.equal(loading.at(-1), false)
  assert.equal(reader.invalidate(), false)
})

test('旧请求报错不会覆盖写入成功后的新结果', async () => {
  const { reader, pending, errors, renders } = fixture()
  const old = reader.refresh()
  reader.invalidate()
  const current = reader.refresh()
  await Promise.resolve()
  pending[1].resolve('新')
  await current
  pending[0].reject(new Error('旧请求失败'))
  await old
  assert.deepEqual(errors, [])
  assert.deepEqual(renders, ['新'])
})

test('刷新失败保留旧内容，重新进入可以重试', async () => {
  const { reader, pending, renders, errors } = fixture()
  const initial = reader.refresh()
  await Promise.resolve()
  pending[0].resolve('上次成功')
  await initial
  const poll = reader.refresh('poll')
  await Promise.resolve()
  pending[1].reject(new Error('暂时不可用'))
  await poll
  assert.deepEqual(renders, ['上次成功'])
  assert.equal(errors.length, 1)
  const retry = reader.refresh('enter')
  await Promise.resolve()
  pending[2].resolve('已恢复')
  await retry
  assert.deepEqual(renders, ['上次成功', '已恢复'])
})

for (const hidden of [true, false]) {
  test('任务轮询遵循页面可见状态，恢复时只立即补读一次，离开后不再请求，初始隐藏=' + hidden, t => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const source = Object.assign(new EventTarget(), { hidden })
    let count = 0
    const stop = pollWhileVisible(() => { count++ }, 2500, source)
    t.mock.timers.tick(2500)
    const baseline = hidden ? 0 : 1
    assert.equal(count, baseline)
    const setHidden = (value: boolean) => {
      source.hidden = value
      source.dispatchEvent(new Event('visibilitychange'))
    }
    setHidden(true)
    t.mock.timers.tick(7500)
    assert.equal(count, baseline)
    setHidden(false)
    setHidden(false)
    assert.equal(count, baseline + 1)
    t.mock.timers.tick(2500)
    assert.equal(count, baseline + 2)
    stop()
    setHidden(true)
    setHidden(false)
    t.mock.timers.tick(2500)
    assert.equal(count, baseline + 2)
  })
}
