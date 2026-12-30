import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { Readable } from 'node:stream'
import test from 'node:test'
import { WedBusinessError, wedRechargeTaskList } from '../api/protocol/wedRecharge.js'

test('独立工具只提交一次列表请求，保持两种响应格式及本工具的错误类型', async t => {
  const json = JSON.stringify({ code: '0', data: [{ taskId: 'example' }] })
  const replies: [number, string][] = [
    [200, json], [200, Buffer.from(json).toString('base64')], [401, ''], [503, json],
    [200, '{"code":"GOTO_LOGIN"}'], [200, '{"code":"FAIL","msg":"样例失败"}'],
  ]
  const request = t.mock.method(https, 'request', ((url: URL, options: https.RequestOptions, callback: (res: unknown) => void) => {
    assert.equal(options.method, 'POST')
    assert.ok(url.pathname.endsWith('/wedrecharge/taskList'))
    const [statusCode, body] = replies.shift()!
    const req = new EventEmitter()
    return Object.assign(req, {
      write: (value: string) => assert.equal(value, '{}'),
      end() {
        callback(Object.assign(Readable.from([body]), { statusCode, headers: {} }))
        req.emit('close')
      },
    })
  }) as unknown as typeof https.request)
  const list = () => wedRechargeTaskList({cookie: 'HLWHD_SESSION_TOKEN=example'})
  const tasks = await list()
  assert.equal(tasks[0].taskId, 'example')
  assert.deepEqual(await list(), tasks)
  await assert.rejects(list(), /HTTP 401/)
  await assert.rejects(list(), /HTTP 503/)
  for (const code of ['GOTO_LOGIN', 'FAIL']) {
    await assert.rejects(list(), err => err instanceof WedBusinessError && err.code === code)
  }
  assert.equal(request.mock.callCount(), 6)
})
