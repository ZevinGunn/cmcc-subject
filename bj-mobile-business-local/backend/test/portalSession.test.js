import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

test('门户路由只读一次会话，优先正文，业务拒绝保留 HTTP 200 与原错误码', async t => {
  // 实际存储在模块加载时会读取并清理过期会话，测试隔离该依赖。
  const dir = mkdtempSync(join(tmpdir(), 'portal-session-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}')
  for (const name of ['routes', 'services', 'utils']) mkdirSync(join(dir, name))
  for (const file of ['routes/portalSession.js', 'utils/response.js']) {
    copyFileSync(new URL('../src/' + file, import.meta.url), join(dir, file))
  }
  const store = pathToFileURL(join(dir, 'services/sessionStore.js'))
  writeFileSync(store, `
    export const calls = [], valid = { accessToken: 'fixture' }
    export function getSession(id) {
      calls.push(id)
      return id === 'valid' ? valid : id === 'pending' ? {} : null
    }
  `)
  const { calls, valid } = await import(store.href)
  const { requireSession } = await import(pathToFileURL(join(dir, 'routes/portalSession.js')).href)
  const replies = []
  const res = { status(code) { assert.equal(code, 200); return this }, json(data) { replies.push(data) } }
  const query = { sessionId: 'valid' }
  assert.equal(requireSession({}, res), null)
  assert.equal(requireSession({ body: { sessionId: 'pending' }, query }, res), null)
  assert.equal(requireSession({ body: { sessionId: '' }, query }, res), valid)
  assert.equal(requireSession({ body: query }, res), valid)
  assert.deepEqual(calls, [undefined, 'pending', 'valid', 'valid'])
  assert.deepEqual(replies, [
    { ok: false, errorCode: 'SESSION_NOT_FOUND', message: '登录会话不存在或已过期，请重新登录' },
    { ok: false, errorCode: 'NOT_LOGGED_IN', message: '当前会话未完成门户登录，请重新登录' },
  ])
})
