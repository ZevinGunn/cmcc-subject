import assert from 'node:assert/strict'
import test from 'node:test'
import type { Request, Response } from 'express'
import taskRoutes from '../routes/tasks.js'
import workerRoutes from '../routes/worker.js'
import {
  getServiceLoginAccess,
  isAdminRequest,
  parseCookieHeader,
  resolveScopedPermission,
} from '../services/serviceLoginGuard.js'

function request(headers: Record<string, string> = {}, ip = '192.0.2.42') {
  return { ip, hostname: 'example.invalid', header: (name: string) => headers[name] } as unknown as Request
}

const original = process.env
test.beforeEach(() => { process.env = { ADMIN_KEY: 'example' } })
test.afterEach(() => { process.env = original })

test('管理员请求与普通用户权限保持独立，管理员密钥存在时本地请求也需验证', () => {
  assert.equal(isAdminRequest(request()), false)
  assert.equal(isAdminRequest(request({}, '127.0.0.1')), false)
  assert.equal(isAdminRequest(request({ 'x-admin-key': 'wrong' })), false)
  assert.equal(isAdminRequest(request({ 'x-admin-key': ' example ' })), true)
  assert.equal(isAdminRequest(request({ cookie: 'admin_key=example;admin_key=wrong' })), false)
  assert.equal(isAdminRequest(request({ cookie: 'admin_key=wrong; admin_key=example' })), true)
  assert.deepEqual(parseCookieHeader('broken; a=b=c;  =no; x= '), { a: 'b=c', x: '' })
  assert.deepEqual(parseCookieHeader(), {})
  assert.equal(resolveScopedPermission({ currentUserOwnsResource: false, currentUserPermission: true, isAdmin: false }), false)
  assert.equal(resolveScopedPermission({ currentUserOwnsResource: true, currentUserPermission: false, isAdmin: true }), false)
  process.env.CMCC_PUBLIC_SERVICE_LOGIN_ENABLED = '0'
  process.env.CMCC_ADMIN_SERVICE_LOGIN_ENABLED = 'true'
  assert.equal(getServiceLoginAccess(request()).ok, false)
  assert.equal(getServiceLoginAccess(request({ 'x-admin-key': 'example' })).ok, true)
  delete process.env.ADMIN_KEY
  assert.equal(isAdminRequest(request()), false)
  assert.equal(isAdminRequest(request({}, '::1')), true)
})

test('任务和 worker 路由在接触业务数据前返回 403', async t => {
  const outbound = t.mock.method(globalThis, 'fetch', async () => { throw new Error('禁止访问上游') })
  for (const [router, method, url] of [
    [taskRoutes, 'GET', '/cmcc-auto-checkin/capabilities'],
    [taskRoutes, 'GET', '/schedules/list'],
    [workerRoutes, 'POST', '/refresh-cookies'],
    [workerRoutes, 'POST', '/refresh-tokens'],
    [workerRoutes, 'POST', '/refresh-cookies-then-tokens'],
  ] as const) {
    const req = Object.assign(request({ 'x-admin-key': 'wrong' }), { method, url })
    Object.defineProperty(req, 'body', { get() { throw new Error('拒绝前不应读取业务数据') } })
    let code = 0
    const body = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const res = {
        status(value: number) { code = value; return this },
        json: resolve,
      } as unknown as Response
      router(req, res, error => reject(error || new Error(url)))
    })
    assert.equal(code, 403, url)
    assert.equal(typeof body.requestId, 'string')
    assert.deepEqual(body, { ok: false, errorCode: 'FORBIDDEN', message: 'Forbidden', requestId: body.requestId })
  }
  assert.equal(outbound.mock.callCount(), 0)
})
