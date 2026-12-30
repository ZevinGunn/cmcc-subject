import assert from 'node:assert/strict'
import { test } from 'node:test'
import express from 'express'
import { createWorkspaceActivitiesRouter } from '../routes/workspaceActivities.js'

test('活动网关绑定站点身份，隔离站点凭据、内部密钥和公开页上下文', async () => {
  const calls: Array<{ url: string; options: RequestInit }> = []
  let authorized = true
  const app = express()
  app.use(express.json())
  app.use(express.urlencoded({ extended: false }))
  app.use('/api/workspace/activities-app', createWorkspaceActivitiesRouter({
    identity: async req => {
      if (!authorized) throw Object.assign(new Error('请登录'), { status: 401 })
      return req.query.publicLinkId === '9da856cb57ff' ? 'public-owner' : 'admin-owner'
    },
    settings: () => ({ enabled: true, port: 3117, serviceKey: 'server-only-secret'.repeat(3) }),
    gateway: { enabled: () => true, json: async () => ({ accounts: [] }) as any, stream: async () => { throw new Error('unused') } },
    request: (async (url: string, options: RequestInit) => {
      calls.push({ url, options })
      return new Response('<h1>签到有礼</h1>', { headers: { 'Content-Type': 'text/html', 'Set-Cookie': 'lxact_fixture=session; Path=/api/workspace/activities-app/; HttpOnly; Secure' } })
    }) as typeof fetch,
  }))
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  const base = `http://127.0.0.1:${(server.address() as any).port}/api/workspace/activities-app`
  try {
    let response = await fetch(`${base}/checkin`, { headers: { Cookie: 'admin_key=private; lxact_fixture=accepted', Authorization: 'Bearer private' } })
    assert.equal(response.status, 200)
    assert.match(await response.text(), /签到有礼/)
    assert.equal((calls[0].options.headers as any).Cookie, 'lxact_fixture=accepted')
    assert.equal((calls[0].options.headers as any).Authorization, undefined)
    assert.equal((calls[0].options.headers as any)['X-Workspace-Owner'], 'admin-owner')
    assert.match(response.headers.get('set-cookie') || '', /HttpOnly/)
    assert.equal(response.headers.get('x-workspace-service'), null)
    response = await fetch(`${base}/public/9da856cb57ff/api/checkin/status`)
    assert.equal(response.status, 200)
    assert.equal(calls[1].url, 'http://127.0.0.1:3118/api/checkin/status')
    assert.equal((calls[1].options.headers as any)['X-Workspace-Owner'], 'public-owner')
    assert.equal((calls[1].options.headers as any)['X-Activities-Prefix'], '/api/workspace/activities-app/public/9da856cb57ff')
    const before = calls.length
    for (const path of ['/integration/status?link=9da856cb57ff', '/integration/status?publicLinkId=9da856cb57ff',
      '/public/9da856cb57ff/integration/status?link=other', '/integration/activity-ledger', '/integration/%61ctivity-ledger',
      '/integration/recharge-window', '/integration/%72echarge-window']) {
      assert.equal((await fetch(base + path)).status, 403)
    }
    for (const path of ['/integration/sync', '/integration/%73ync', '/public/9da856cb57ff/integration/sync']) {
      response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      assert.equal(response.status, 403)
    }
    response = await fetch(`${base}/integration/accounts`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://untrusted.example' }, body: '{}' })
    assert.equal(response.status, 403)
    response = await fetch(`${base}/integration/accounts`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })
    assert.equal(response.status, 415)
    assert.equal(calls.length, before)
    response = await fetch(`${base}/coupon-verification/mgt/decision-captcha/api/v1`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'challenge=human-input',
    })
    assert.equal(response.status, 200)
    assert.equal(calls.at(-1)?.options.body, 'challenge=human-input')
    assert.equal((calls.at(-1)?.options.headers as any)['Content-Type'], 'application/x-www-form-urlencoded')
    const authenticatedCalls = calls.length
    authorized = false
    assert.equal((await fetch(`${base}/static/workspace.js`)).status, 401)
    assert.equal(calls.length, authenticatedCalls)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
