import assert from 'node:assert/strict'
import test from 'node:test'
import type { Response } from 'express'
import { fail } from '../routes/routeError.js'

test('路由错误保留请求标识和业务错误码，仅在显式提供明细时返回 response', () => {
  for (const detail of [undefined, null, false, 0, '', { reason: 'fixture' }]) {
    const writes: unknown[] = []
    const res = {
      status(value: number) { writes.push(value); return this },
      json(value: unknown) { writes.push(value) },
    } as unknown as Response
    fail(res, 404, '不存在', 'request-1', 'NOT_FOUND', detail)
    const body = { ok: false, message: '不存在', errorCode: 'NOT_FOUND', requestId: 'request-1' }
    assert.deepEqual(writes, [404, detail === undefined ? body : { ...body, response: detail }])
  }
})
