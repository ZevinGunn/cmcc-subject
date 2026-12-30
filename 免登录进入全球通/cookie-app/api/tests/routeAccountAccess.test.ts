import assert from 'node:assert/strict'
import test from 'node:test'
import type { Request, Response } from 'express'
import { createAccountAccess } from '../routes/accountAccess.js'
import aigouOrders from '../routes/aigouOrders.js'
import benefitOrders from '../routes/benefitOrders.js'
import bmccActivityOrder from '../routes/bmccActivityOrder.js'
import broadbandOrders from '../routes/broadbandOrders.js'
import businessOrder from '../routes/businessOrder.js'
import businessQuery from '../routes/businessQuery.js'
import luckyThreeDay from '../routes/luckyThreeDay.js'
import qqtPremiumBroadbandOrders from '../routes/qqtPremiumBroadbandOrders.js'
import shopQuery from '../routes/shopQuery.js'
import type { UserPermissions } from '../services/userAuthStore.js'

const req = {} as Request
const linked = {
  id: 'linked', label: '13800000001 和 13900000002', phoneMasked: '138****0001',
  phone: '13800000001', displayPhone: '主号 13800000001', internal: 'private',
}

function fixture(permissions: UserPermissions | null, admin = false) {
  const calls: string[] = []
  const access = createAccountAccess({
    isAdminRequest() { calls.push('admin'); return admin },
    async findCurrentUser() {
      calls.push('user')
      return permissions ? { id: 'u', permissions } : null
    },
    async listUserAccountSummaries(id) {
      calls.push('linked:' + id)
      return [linked]
    },
    async listAccountSummaries(options) {
      assert.deepEqual(options, { includeDisabled: false })
      calls.push('all')
      return [linked, { id: 'empty', phoneMasked: '' }, { id: 'raw', phoneMasked: '', phone: '13900000002' }]
    },
    async getAccountById(id) {
      calls.push('get:' + id)
      return id === 'missing' ? null : { id }
    },
  })
  return { ...access, calls }
}

function response() {
  const received = { status: 200, body: undefined as Record<string, unknown> | undefined }
  const res = {
    status(code: number) { received.status = code; return this },
    json(body: Record<string, unknown>) { received.body = body },
  } as unknown as Response
  return { received, res }
}

test('订购与活动独立授权，未登录或缺少对应权限时终止且不枚举账号', async () => {
  for (const [gate, permissions, message, errorCode] of [
    ['orderAccess', { benefitActivity: true }, '当前用户未开启业务订购权限', 'BUSINESS_ORDER_FORBIDDEN'],
    ['activityAccess', { businessOrder: true }, '当前用户未开启权益活动权限', 'BENEFIT_ACTIVITY_FORBIDDEN'],
  ] as const) {
    for (const user of [null, permissions]) {
      const access = fixture(user)
      const { received, res } = response()
      await access[gate].accountList(assert.fail)(req, res)
      const requestId = received.body?.requestId
      assert.equal(typeof requestId, 'string')
      assert.equal(received.status, user ? 403 : 401)
      assert.deepEqual(received.body, {
        ok: false, message: user ? message : '请先登录账号中心',
        errorCode: user ? errorCode : 'UNAUTHENTICATED', requestId,
      })
      assert.deepEqual(access.calls, ['admin', 'user'])
    }
  }
})

test('订购与活动绑定会话所有者，管理员不读取普通用户会话', async () => {
  const admin = fixture({}, true)
  const user = fixture({ businessOrder: true, benefitActivity: true })
  for (const gate of ['orderAccess', 'activityAccess'] as const) {
    assert.deepEqual(await admin[gate].check(req), { ownerKey: 'admin', isAdmin: true })
    assert.deepEqual(await user[gate].check(req), { ownerKey: 'user:u', isAdmin: false, userId: 'u' })
  }
  assert.deepEqual(admin.calls, ['admin', 'admin'])
  assert.deepEqual(user.calls, ['admin', 'user', 'admin', 'user'])
})

test('列表只投影四个字段，标签内多个号码、原始号码回退、空标签均保留旧契约', async () => {
  const masked = {
    id: 'linked', label: '138****0001 和 139****0002', phoneMasked: '138****0001', displayPhone: '主号 138****0001',
  }
  for (const admin of [false, true]) {
    const access = fixture({ businessOrder: true }, admin)
    const { received, res } = response()
    await access.orderAccess.accountList(assert.fail)(req, res)
    assert.deepEqual(access.calls, admin ? ['admin', 'all'] : ['admin', 'user', 'linked:u'])
    assert.deepEqual(received.body.data, {
      accounts: admin ? [
        masked,
        { id: 'empty', label: '未命名账号', phoneMasked: '', displayPhone: '' },
        { id: 'raw', label: '139****0002', phoneMasked: '139****0002', displayPhone: '139****0002' },
      ] : [masked],
    })
  }
})

test('宽带受理中管理员仅检查账号存在，用户仅查本人绑定', async () => {
  for (const admin of [true, false]) {
    const access = fixture({ businessOrder: true }, admin)
    const owner = await access.orderAccess.check(req)
    if ('errorCode' in owner) assert.fail(owner.errorCode)
    assert.equal(await access.canUseBroadbandAccount(owner, 'linked'), true)
    assert.equal(await access.canUseBroadbandAccount(owner, 'foreign'), admin)
    assert.equal(await access.canUseBroadbandAccount(owner, 'missing'), false)
    assert.deepEqual(access.calls, admin
      ? ['admin', 'get:linked', 'get:foreign', 'get:missing']
      : ['admin', 'user', 'linked:u', 'linked:u', 'linked:u'])
  }
})

test('业务与商城查询优先用户绑定，未关联时才检查管理员，拒绝文案各自保留', async () => {
  for (const [scope, message] of [
    ['businessQuery', '只能查询当前用户已关联账号'],
    ['shopQuery', '只能操作当前用户已关联账号'],
  ] as const) {
    const dual = fixture({}, true)
    assert.deepEqual(await dual.canQueryAccount(req, 'linked', scope), { ok: true })
    assert.deepEqual(dual.calls, ['user', 'linked:u'])
    assert.deepEqual(await dual.canQueryAccount(req, 'foreign', scope), { ok: true })
    assert.deepEqual(dual.calls.slice(2), ['user', 'linked:u', 'admin'])
    assert.deepEqual(await fixture({}).canQueryAccount(req, 'foreign', scope), { ok: false, message })
    assert.deepEqual(await fixture(null).canQueryAccount(req, 'linked', scope), { ok: false, message: '请先登录专属账号' })
  }
})

test('双重身份退订本人账号时管理员不得替代用户权限，业务和商城互不授权', async () => {
  for (const scope of ['businessQuery', 'shopQuery'] as const) {
    for (const admin of [true, false]) {
      for (const permissions of [null, {}, { businessQuery: true }, { shopQuery: true }]) {
        const access = fixture(permissions, admin)
        assert.equal(await access.canUnsubscribe(req, 'linked', scope), permissions ? Boolean(permissions[scope]) : admin)
        assert.equal(await access.canUnsubscribe(req, 'foreign', scope), admin)
        const start = access.calls.length
        assert.equal(await access.canUnsubscribe(req, '', scope), admin)
        assert.deepEqual(access.calls.slice(start), ['user', 'admin'])
      }
    }
  }
})

test('九条路由未登录时原地拒绝，订购活动与查询沿用各自 HTTP 状态和错误码', async (t) => {
  const outbound = t.mock.method(globalThis, 'fetch', () => assert.fail('拒绝前不应外连'))
  for (const [router, method, url, expected] of [
    [aigouOrders, 'GET', '/catalog', 401],
    [aigouOrders, 'GET', '/cart/catalog', 401],
    [benefitOrders, 'GET', '/accounts', 401],
    [bmccActivityOrder, 'POST', '/sessions', 401],
    [broadbandOrders, 'POST', '/sessions', 401],
    [businessOrder, 'GET', '/accounts', 401],
    [businessQuery, 'POST', '/accounts/foreign/prepare', 403],
    [luckyThreeDay, 'GET', '/accounts', 401],
    [qqtPremiumBroadbandOrders, 'POST', '/sessions', 401],
    [shopQuery, 'POST', '/accounts/foreign/prepare', 403],
  ] as const) {
    const request = { method, url, ip: '192.0.2.4', hostname: 'example.invalid', header: () => undefined } as unknown as Request
    Object.defineProperty(request, 'body', { get() { throw new Error('拒绝前不应读取业务数据') } })
    const { res, received } = response()
    await new Promise<void>((resolve, reject) => {
      const json = res.json
      res.json = body => { json(body); resolve(); return res }
      router(request, res, error => reject(error || new Error(url)))
    })
    assert.equal(received.status, expected, url)
    assert.equal(typeof received.body.requestId, 'string')
    assert.deepEqual(received.body, {
      ok: false, requestId: received.body.requestId,
      errorCode: expected === 401 ? 'UNAUTHENTICATED' : 'FORBIDDEN',
      message: expected === 401 ? '请先登录账号中心' : '请先登录专属账号',
    })
  }
  assert.equal(outbound.mock.callCount(), 0)
})
