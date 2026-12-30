import test from 'node:test'
import assert from 'node:assert/strict'
import { requestAnnouncement } from '../lib/announcementRequest'
import { ApiClientError } from '../v2/lib/api'
import { activityErrorDialog, broadbandErrorDialog } from '../v2/lib/operationFailure'

test('公告客户端保留同源请求、状态信封和非 JSON 错误语义', async t => {
  const requests: RequestInit[] = []
  const bodies = ['{"ok":true,"data":0}', '{"ok":false,"message":"业务拒绝"}', '{"ok":false}', '<html>']
  t.mock.method(globalThis, 'fetch', async (_path: string, init: RequestInit) => {
    requests.push(init)
    return new Response(bodies.shift(), { status: 200 })
  })
  assert.equal(await requestAnnouncement('/mock'), 0)
  assert.deepEqual(requests[0], { credentials: 'same-origin', headers: undefined })
  const body = '{}'
  await assert.rejects(requestAnnouncement('/mock', { method: 'POST', body, headers: { Accept: 'application/json' } }), /业务拒绝/)
  assert.deepEqual(requests[1], {
    method: 'POST', body, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
  })
  await assert.rejects(requestAnnouncement('/mock'), /请求失败/)
  await assert.rejects(requestAnnouncement('/mock'), SyntaxError)
  assert.equal(requests.length, 4)
})

test('活动和宽带提示保留请求标识及各自的未知错误文案', () => {
  const error = new ApiClientError({ status: 400, message: '模拟拒绝', requestId: 'req', errorCode: 'TEST' })
  for (const dialog of [activityErrorDialog, broadbandErrorDialog]) {
    assert.deepEqual(dialog(error), { type: 'error', title: '操作失败', message: '模拟拒绝（请求 req）', errorCode: 'TEST' })
    assert.equal(dialog(new Error('本地错误')).message, '本地错误')
  }
  assert.equal(activityErrorDialog(null).message, '请求失败，请稍后重试')
  assert.equal(broadbandErrorDialog(null).message, '请求失败')
})
