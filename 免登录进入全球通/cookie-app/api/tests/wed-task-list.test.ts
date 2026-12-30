import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { Readable } from 'node:stream'
import test from 'node:test'
import { WedAuthenticationExpired, wedRechargeTaskList } from '../services/wedRecharge.js'

test('任务列表兼容 JSON 和 Base64，区分 HTTP、登录及业务失败', async t => {
  const json = JSON.stringify({ code: '0', data: [{ taskId: 'example' }] })
  const replies: [number, string][] = [
    [200, json], [200, Buffer.from(json).toString('base64')], [401, ''], [503, json],
    [200, '{"code":"GOTO_LOGIN"}'], [200, '{"code":"FAIL","msg":"样例失败"}'],
  ]
  t.mock.method(https, 'request', ((url: string, options: https.RequestOptions, callback: (res: unknown) => void) => {
    assert.equal(options.method, 'POST')
    assert.match(url, /\/wedrecharge\/taskList$/)
    const [statusCode, body] = replies.shift()!
    return Object.assign(new EventEmitter(), {
      getHeaders: () => options.headers,
      setTimeout: (ms: number) => assert.equal(ms, 15000),
      write: (value: string) => assert.equal(value, '{}'),
      end: () => callback(Object.assign(Readable.from([body]), { statusCode, headers: {} })),
    })
  }) as unknown as typeof https.request)
  const list = () => wedRechargeTaskList({ cookie: 'HLWHD_SESSION_TOKEN=example' })
  const tasks = await list()
  assert.equal(tasks[0].taskId, 'example')
  assert.deepEqual(await list(), tasks)
  await assert.rejects(list(), WedAuthenticationExpired)
  await assert.rejects(list(), /HTTP 503/)
  await assert.rejects(list(), WedAuthenticationExpired)
  await assert.rejects(list(), /样例失败/)
  assert.equal(replies.length, 0)
})
