import assert from 'node:assert/strict'
import { test } from 'node:test'
import express from 'express'
import { createWorkspaceRouter } from '../routes/workspace.js'
import { WorkspaceError, type WorkspaceGateway } from '../services/workspace/gateway.js'
import { runWorkspaceSchedulerTick, WorkspaceScheduler } from '../services/workspace/scheduler.js'
import { createCaptchaGrant, createCaptchaRouter } from '../services/workspace/captcha.js'
import { filterWorkspaceCapture, MOBILE_CAPTURE_ORIGIN, MOBILE_CAPTURE_PATHS } from '../../shared/workspaceCapture.js'
import { moduleRouter } from '../routes/cmccModule.js'

test('账号中心内部同步地址不向浏览器代理开放', async () => {
  const app = express()
  app.use('/module', moduleRouter(async () => ({ id: 'fixture-admin', username: 'admin', role: 'super_admin' }) as any,
    { port: 1, key: 'fixture-key' }))
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  const base = `http://127.0.0.1:${(server.address() as any).port}`
  try {
    assert.equal((await fetch(base + '/module/internal/directory')).status, 403)
    assert.equal((await fetch(base + '/module/internal/accounts/import-har', { method: 'POST' })).status, 403)
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

test('官方验证文档限制授权、来源和脚本权限，资源代理不转发站点凭据', async () => {
  let enabled = true
  const calls: any[] = []
  const service: WorkspaceGateway = {
    enabled: () => enabled,
    async json(owner, method, route, body) {
      calls.push({ owner, method, route, body })
      return { status: 200, contentType: 'text/javascript', body: Buffer.from('/* fixture */').toString('base64') } as any
    },
    async stream() { throw new Error('not used') },
  }
  const app = express()
  app.use('/api/workspace-captcha', express.raw({ type: () => true }), createCaptchaRouter(service))
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  const base = `http://127.0.0.1:${(server.address() as any).port}`
  const root = createCaptchaGrant('captcha-owner')
  const frame = `${base}${root}frame?${new URLSearchParams({ nonce: '11111111-1111-4111-8111-111111111111', origin: base })}`
  try {
    const response = await fetch(frame)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') || '', /text\/html/)
    assert.match(response.headers.get('content-security-policy') || '', /sandbox allow-scripts;/)
    assert.ok(!response.headers.get('content-security-policy')?.includes('allow-same-origin'))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const html = await response.text()
    assert.ok(html.includes(`${base}${root}mgt/decision-captcha`) || html.includes(`${base}${root}`))
    assert.ok(html.includes('parent.postMessage'))
    assert.equal(calls.length, 0)
    const untrusted = new URL(frame)
    untrusted.searchParams.set('origin', 'https://untrusted.example')
    assert.equal((await fetch(untrusted)).status, 400)
    untrusted.searchParams.set('origin', base)
    untrusted.searchParams.set('nonce', '"></script><script>alert(1)</script>')
    assert.equal((await fetch(untrusted)).status, 400)
    assert.equal((await fetch(frame, { method: 'POST' })).status, 400)
    assert.equal((await fetch(frame.replace(root, `/api/workspace-captcha/${'0'.repeat(64)}/`))).status, 403)
    await fetch(`${base}${root}mgt/decision-captcha/zw-captcha/index.js`, { headers: { Cookie: 'site=fixture', Authorization: 'Bearer fixture', 'User-Agent': 'fixture-browser' } })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].owner, 'captcha-owner')
    assert.deepEqual(calls[0].body.headers, { 'User-Agent': 'fixture-browser', Accept: '*/*' })
    enabled = false
    assert.equal((await fetch(frame)).status, 403)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

async function fixture(work: (args: { base: string; calls: any[]; settings: any }) => Promise<void>) {
  const calls: any[] = [], settings = { enabled: true, online: true, unconfirmed: false, authorized: true, publicActor: false, sourceValid: true, source: '', username: 'admin-one', notificationsEnabled: true }
  const service: WorkspaceGateway = {
    enabled: () => settings.enabled,
    async json(owner, method, route, body) {
      calls.push({ owner, method, route, body })
      if (!settings.online) throw new Error('private fixture service detail')
      if (route.startsWith('/v1/admin-number-pool/')) return { removed: !settings.unconfirmed, id: route.split('/').pop() } as any
      if (route === '/v1/number-pool') return { numbers: [] } as any
      if (route === '/v1/status') return { available: true } as any
      if (route === '/v1/lingxi/campaign' && method === 'GET') return { settings: { accountIds: ['one'] } } as any
      if (route === '/v1/accounts/disabled') throw new WorkspaceError('已停用', 'ACCOUNT_DISABLED', 403)
      if (route.startsWith('/v1/accounts/')) return { account: { id: 'one', sourceId: settings.source } } as any
      if (route === '/v1/lingxi/conversations/one') return { conversation: { accountId: 'one' } } as any
      return { accounts: [], accepted: true } as any
    },
    async stream(owner, route, body) {
      calls.push({ owner, method: 'STREAM', route, body })
      return new Response('data: {"type":"delta","text":"测试回复"}\n\ndata: {"type":"done","state":"completed"}\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    },
  }
  const app = express()
  app.use(express.json({ limit: '1mb' }))
  app.get('/api/legacy-probe', (_req, res) => res.json({ ok: true }))
  app.use('/api/workspace/v1', createWorkspaceRouter(service, {
    identity: async () => { if (!settings.authorized) throw new WorkspaceError('请登录', 'SITE_LOGIN_REQUIRED', 401); return settings.publicActor ? 'admin-shared' : 'admin-one' },
    directoryAdmin: async () => ({ username:'admin', id:'admin-one', role:'super_admin' }) as any,
    adminUsername: async () => settings.publicActor ? 'ZevinGunn' : settings.username,
    candidates: async () => [{ id: 'old', phoneMasked: '199****0000' }],
    snapshot: async id => ({ sourceId: id, phone: '19900000000', cookie: 'JSESSIONID=server-fixture' }),
    checkSource: async () => { if (!settings.sourceValid) throw new WorkspaceError('已撤权', 'SOURCE_REVOKED', 403) },
    notificationsEnabled: () => settings.notificationsEnabled,
  }))
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  try { await work({ base: `http://127.0.0.1:${(server.address() as any).port}`, calls, settings }) }
  finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
}
const headers = { 'X-Workspace-Client': '1', 'Content-Type': 'application/json' }

test('仅目录管理员能读取活动台账，活动和分页由本地网关校验', async () => fixture(async ({ base, settings, calls }) => {
  const path = base + '/api/workspace/v1/activity-ledger'
  assert.equal((await fetch(path, { headers })).status, 403)
  settings.username = 'admin'
  settings.publicActor = true
  assert.equal((await fetch(path, { headers })).status, 403)
  settings.publicActor = false
  for (const query of ['?slug=../access', '?page=0', '?page=1&page=2', '?slug=checkin&slug=star-day']) {
    assert.equal((await fetch(path + query, { headers })).status, 400)
  }
  assert.equal(calls.length, 0)
  const response = await fetch(path + '?slug=checkin&page=2&owner=other', { headers })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(calls, [{ owner: 'admin-one', route: '/v1/admin-activity-ledger/checkin/2', method: 'GET', body: undefined }])
}))

test('逐号日志只向站点管理员开放，校验尾号、日期与页码并隔离所有者', async () => fixture(async ({ base, settings, calls }) => {
  const path = base + '/api/workspace/v1/activity-logs?slug=commands'
  assert.equal((await fetch(path, { headers })).status, 403)
  settings.username = 'admin'
  settings.publicActor = true
  assert.equal((await fetch(path, { headers })).status, 403)
  settings.publicActor = false
  for (const query of ['&phone=00000', '&phone=3&phone=2', '&day=2026-02-29', '&page=0', '&slug=../admin']) {
    assert.equal((await fetch(path + query, { headers })).status, 400)
  }
  assert.equal(calls.length, 0)
  const response = await fetch(path + '&day=2026-12-30&phone=0001&page=2&owner=other', { headers })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(calls, [{ owner: 'admin-one', route: '/v1/admin-activity-logs/commands/2/2026-12-30/0001', method: 'GET', body: undefined }])
}))

test('工作台离线、关闭或缺少站点身份时保持原有接口可用', async () => fixture(async ({ base, settings }) => {
  settings.online = false
  let response = await fetch(`${base}/api/workspace/v1/status`, { headers })
  assert.equal((await response.json()).data.available, false)
  response = await fetch(`${base}/api/workspace/v1/accounts`, { headers })
  assert.equal(response.status, 503)
  assert.ok(!(await response.text()).includes('private fixture'))
  settings.authorized = false
  assert.equal((await fetch(`${base}/api/workspace/v1/status`, { headers })).status, 401)
  assert.equal((await fetch(`${base}/api/legacy-probe`)).status, 200)
}))

test('工作台拒绝跨站、缺少专用请求头和非法验证码，且不向上游调用', async () => fixture(async ({ base, calls }) => {
  assert.equal((await fetch(`${base}/api/workspace/v1/accounts`)).status, 403)
  assert.equal((await fetch(`${base}/api/workspace/v1/accounts`, { headers: { ...headers, Origin: 'https://untrusted.test' } })).status, 403)
  assert.equal((await fetch(`${base}/api/workspace/v1/auth/login`, { method: 'POST', headers, body: JSON.stringify({ phone: '19900000000', code: '123', attemptId: 'one' }) })).status, 400)
  assert.equal(calls.length, 0)
}))

test('Cookie 只由服务端快照提供，浏览器不能注入 Cookie 和账号主体', async () => fixture(async ({ base, calls }) => {
  const response = await fetch(`${base}/api/workspace/v1/accounts/link`, { method: 'POST', headers, body: JSON.stringify({ sourceId: 'old', cookie: 'attacker', owner: 'admin-two' }) })
  assert.equal(response.status, 200)
  assert.equal(calls[0].owner, 'admin-one')
  assert.equal(calls[0].body.cookie, 'JSESSIONID=server-fixture')
  assert.ok(!(await response.text()).includes('JSESSIONID'))
}))

test('撤销来源凭据后禁止换票和发送，禁止调用内部任务执行接口', async () => fixture(async ({ base, calls, settings }) => {
  settings.source = 'old'; settings.sourceValid = false
  assert.equal((await fetch(`${base}/api/workspace/v1/accounts/one/refresh`, { method: 'POST', headers, body: '{}' })).status, 403)
  assert.equal(calls.filter(c => c.method === 'POST').length, 0)
  assert.equal((await fetch(`${base}/api/workspace/v1/lingxi/tasks/one/run`, { method: 'POST', headers, body: '{}' })).status, 404)
}))

test('流式回复通过站点身份和来源检查后透传，任务参数不包含外部凭据', async () => fixture(async ({ base, calls }) => {
  const response = await fetch(`${base}/api/workspace/v1/lingxi/conversations/one/messages`, { method: 'POST', headers,
    body: JSON.stringify({ message: '测试', requestId: 'a'.repeat(32), cookie: 'do-not-forward' }) })
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8')
  assert.match(await response.text(), /测试回复/)
  assert.equal(calls.find(c => c.method === 'STREAM').body.cookie, undefined)
  assert.equal(calls.find(c => c.method === 'STREAM').owner, 'admin-one')
}))

test('定时发送前检查管理员和来源状态，撤权后停止且不发送', async () => {
  const calls: string[] = []
  const gateway: WorkspaceGateway = {
    enabled: () => true,
    async json(owner, method, route) {
      calls.push(`${method} ${owner} ${route}`)
      if (route === '/internal/due') return { tasks: [{ id: 'one', owner: 'deleted-admin', account_id: 'a' }, { id: 'two', owner: 'valid-admin', account_id: 'b' }, { id: 'three', owner: 'valid-admin', account_id: 'c' }] } as any
      if (route === '/v1/accounts/b') return { account: { sourceId: 'revoked-source' } } as any
      return { account: {} } as any
    },
    async stream() { throw new Error('not used') },
  }
  await runWorkspaceSchedulerTick(gateway, async id => id === 'valid-admin' ? { id } as any : null, async () => null)
  assert.ok(calls.some(c => c.endsWith('/tasks/one/stop')))
  assert.ok(calls.some(c => c.endsWith('/tasks/two/stop')))
  assert.ok(calls.some(c => c.endsWith('/tasks/three/run')))
  assert.ok(!calls.some(c => c.endsWith('/tasks/one/run') || c.endsWith('/tasks/two/run')))
})

test('定时任务仅转发预建会话标识，非法标识在网关前拒绝', async () => fixture(async ({ base, calls }) => {
  const route = `${base}/api/workspace/v1/lingxi/tasks`
  const task = { accountId: 'one', message: '测试', runAt: '2026-12-01T00:00:00Z', count: 1, preparedConversationId: 'prepared-one', owner: 'attacker', sessionId: 'private-session' }
  const response = await fetch(route, { method: 'POST', headers, body: JSON.stringify(task) })
  assert.equal(response.status, 200)
  const call = calls.filter(c => c.method === 'POST').at(-1)
  assert.equal(call.owner, 'admin-one')
  assert.equal(call.body.preparedConversationId, 'prepared-one')
  assert.equal(call.body.sessionId, undefined)
  assert.equal(call.body.owner, undefined)
  const posts = calls.filter(c => c.method === 'POST').length
  assert.equal((await fetch(route, { method: 'POST', headers, body: JSON.stringify({ ...task, preparedConversationId: 'https://untrusted.invalid' }) })).status, 400)
  assert.equal(calls.filter(c => c.method === 'POST').length, posts)
}))

test('超过 16 个账号按实际账号数独立启动，慢请求不阻塞轮询、新账号与控制请求，同账号不重入', async () => {
  let tasks = Array.from({ length: 20 }, (_, index) => ({ id: `task-${index}`, owner: 'admin-one', account_id: `account-${index}` }))
  const started: string[] = [], releases = new Map<string, () => void>()
  const gateway: WorkspaceGateway = {
    enabled: () => true,
    async json(_owner, _method, route) {
      if (route === '/internal/due') return { tasks } as any
      if (route.startsWith('/v1/accounts/')) return { account: {} } as any
      const id = route.split('/').at(-2)!
      started.push(id)
      await new Promise<void>(resolve => releases.set(id, resolve))
      return {} as any
    },
    async stream() { throw new Error('not used') },
  }
  const scheduler = new WorkspaceScheduler(gateway, async () => ({ id: 'admin-one' }) as any)
  const settle = () => new Promise(resolve => setImmediate(resolve))
  try {
    await scheduler.poll(); await settle()
    assert.equal(started.length, 20, '20 个账号均在任何回复完成前启动')
    await scheduler.poll(); await settle()
    assert.equal(started.length, 20, '轮询不重复启动正在执行的任务')
    releases.get('task-1')!(); await settle()
    tasks = [...tasks, { id: 'task-20', owner: 'admin-one', account_id: 'account-20' }, { id: 'same-account', owner: 'admin-one', account_id: 'account-0' }]
    await scheduler.poll(); await settle()
    assert.ok(started.includes('task-20'), '其他账号仍等待时可派发新任务')
    assert.ok(!started.includes('same-account'), '同账号保持一个在途任务')
  } finally {
    for (const release of releases.values()) release()
    await scheduler.idle(); scheduler.close()
  }
})

test('31 号部分进入运行后，其余 13 号不因 due 列表缩短而等待上一批回复', async () => {
  const allTasks = Array.from({ length: 31 }, (_, index) => ({ id: `task-${index}`, owner: 'admin-one', account_id: `account-${index}` }))
  let tasks = allTasks.slice(0, 18)
  const started = new Set<string>()
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  const gateway: WorkspaceGateway = {
    enabled: () => true,
    async json(_owner, _method, route) {
      if (route === '/internal/due') return { tasks } as any
      if (route.startsWith('/v1/accounts/')) return { account: {} } as any
      started.add(route.split('/').at(-2)!)
      await waiting
      return {} as any
    },
    async stream() { throw new Error('not used') },
  }
  const scheduler = new WorkspaceScheduler(gateway, async () => ({ id: 'admin-one' }) as any)
  const settle = () => new Promise(resolve => setImmediate(resolve))
  try {
    await scheduler.poll(); await settle()
    assert.equal(started.size, 18)
    tasks = allTasks.slice(18)
    await scheduler.poll(); await settle()
    assert.equal(started.size, 31, '尚无回复时，剩余 13 个账号也必须启动')
    await scheduler.poll(); await settle()
    assert.equal(started.size, 31, '轮询不得重入在途任务')
  } finally { release(); await scheduler.idle(); scheduler.close() }
})

test('提前准备且定点派发，取消计划清理本地计时器', async () => {
  const dueAt = new Date(Date.now() + 500).toISOString()
  let tasks = [{ id: 'future', owner: 'admin-one', account_id: 'a', dueAt }]
  const events: Array<{ phase: string; stamp: number }> = []
  const gateway: WorkspaceGateway = {
    enabled: () => true,
    async json(_owner, _method, route) {
      if (route === '/internal/due') return { tasks } as any
      if (route.startsWith('/v1/accounts/')) return { account: {} } as any
      events.push({ phase: route.split('/').at(-1)!, stamp: Date.now() })
      return {} as any
    },
    async stream() { throw new Error('not used') },
  }
  const scheduler = new WorkspaceScheduler(gateway, async () => ({ id: 'admin-one' }) as any)
  try {
    await scheduler.poll(); await scheduler.idle()
    assert.deepEqual(events.map(event => event.phase), ['prepare'])
    await scheduler.poll(); await scheduler.idle()
    assert.equal(events.length, 1, '同轮计划不重复预热')
    await new Promise(resolve => setTimeout(resolve, 900)); await scheduler.idle()
    assert.deepEqual(events.map(event => event.phase), ['prepare', 'run'])
    assert.ok(events[1].stamp >= Date.parse(dueAt), '不提前发送')
    tasks = [{ ...tasks[0], id: 'cancelled', dueAt: new Date(Date.now() + 100).toISOString() }]
    await scheduler.poll(); await scheduler.idle()
    tasks = []; await scheduler.poll()
    await new Promise(resolve => setTimeout(resolve, 900))
    assert.equal(events.filter(event => event.phase === 'run').length, 1)
  } finally { scheduler.close() }
})

test('发送窗口和最多尝试次数可设置，浏览器不能注入内部准备状态', async () => fixture(async ({ base, calls }) => {
  const response = await fetch(`${base}/api/workspace/v1/lingxi/tasks`, { method: 'POST', headers, body: JSON.stringify({ accountId: 'one', message: '测试', runAt: '2026-12-01T00:00:00Z', sendWindowSeconds: 5, maxAttempts: 3, preparedAt: 'forged', preparedFor: 'forged', attemptCount: -1 }) })
  assert.equal(response.status, 200)
  const saved = calls.at(-1).body
  assert.equal(saved.sendWindowSeconds, 5); assert.equal(saved.maxAttempts, 3)
  assert.equal(saved.preparedAt, undefined); assert.equal(saved.preparedFor, undefined); assert.equal(saved.attemptCount, undefined)
}))

const captureFixture = () => ({ log: { entries: MOBILE_CAPTURE_PATHS.map(path => ({ request: { method: 'POST', url: MOBILE_CAPTURE_ORIGIN + path, headers: [{ name: 'User-Agent', value: 'fixture' }, { name: 'Authorization', value: 'private-unused' }], postData: { text: 'fixture-cipher' } }, response: { status: 200, headers: [{ name: 'Set-Cookie', value: 'fixture-required' }], content: { text: 'fixture-response' } }, comment: 'private-unused' })) } })

test('全平台 HAR 同步仅由管理员确认，公开身份不能申请共享写入', async () => fixture(async ({ base, calls, settings }) => {
  settings.username = 'admin'
  const body = JSON.stringify({ capture: captureFixture(), selectionId: 'a'.repeat(32), syncModules: true })
  const path = base + '/api/workspace/v1/accounts/import-har'
  assert.equal((await fetch(path, { method: 'POST', headers, body })).status, 200)
  assert.equal(calls.at(-1).body.syncModules, true)
  settings.publicActor = true
  const count = calls.length
  assert.equal((await fetch(path, { method: 'POST', headers, body })).status, 403)
  assert.equal(calls.length, count)
}))

test('HAR 预览和导入沿用站点身份，只转发裁剪记录和已选标识', async () => fixture(async ({ base, calls }) => {
  for (const suffix of ['/preview', '']) {
    const response = await fetch(`${base}/api/workspace/v1/accounts/import-har${suffix}`, { method: 'POST', headers, body: JSON.stringify({ capture: captureFixture(), selectionId: 'a'.repeat(32), deferVerification: true, owner: 'attacker', renew: true, cookie: 'private-unused' }) })
    assert.equal(response.status, 200)
    const call = calls.at(-1)
    assert.equal(call.owner, 'admin-one')
    assert.equal(call.route, '/v1/accounts/import-har' + suffix)
    assert.ok(!JSON.stringify(call.body).includes('private-unused'))
    assert.equal(call.body.renew, undefined)
    assert.equal(call.body.owner, undefined)
    assert.equal(call.body.selectionId, suffix ? undefined : 'a'.repeat(32))
    assert.equal(call.body.deferVerification, suffix ? undefined : true)
    assert.equal(response.headers.get('cache-control'), 'no-store')
  }
}))

test('HAR 导入拒绝未登录、跨站、超限和无关捕获，不调用内部服务', async () => fixture(async ({ base, calls, settings }) => {
  const route = `${base}/api/workspace/v1/accounts/import-har/preview`
  const post = (body: unknown, extra = {}) => fetch(route, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) })
  settings.authorized = false
  assert.equal((await post({ capture: captureFixture() })).status, 401)
  settings.authorized = true
  assert.equal((await post({ capture: captureFixture() }, { Origin: 'https://evil.invalid' })).status, 403)
  assert.equal((await post({ capture: { log: { entries: [] } } })).status, 422)
  const oversized = captureFixture()
  oversized.log.entries[0].request.postData.text = 'x'.repeat(512 * 1024)
  const rejected = await post({ capture: oversized })
  assert.equal(rejected.status, 413)
  assert.equal((await rejected.json()).errorCode, 'CAPTURE_TOO_LARGE')
  assert.equal(calls.length, 0)
}))

test('每周口令计划沿用管理员及来源检查，过滤浏览器伪造字段', async () => fixture(async ({ base, calls, settings }) => {
  const route = `${base}/api/workspace/v1/lingxi/campaign`
  const campaign = { enabled: true, accountIds: ['one'], weekdays: [2, 4], startTime: '09:59:59', endTime: '10:00:01', burstCount: 5 }
  settings.username = 'ZevinGunn'
  assert.equal((await fetch(route, { method: 'POST', headers, body: JSON.stringify({ ...campaign, owner: 'attacker', cookie: 'private', preparedAt: 'forged' }) })).status, 200)
  assert.deepEqual(calls.at(-1).body, campaign)
  const partial = await fetch(route, { method: 'POST', headers, body: JSON.stringify({ ...campaign, accountIds: ['disabled', 'one'] }) })
  assert.equal((await partial.json()).data.removedAccounts, 1)
  assert.deepEqual(calls.at(-1).body, campaign)
  settings.source = 'source-account'; settings.sourceValid = false
  assert.equal((await fetch(route, { method: 'POST', headers, body: JSON.stringify(campaign) })).status, 403)
  assert.equal((await fetch(route + '/test', { method: 'POST', headers, body: JSON.stringify({ accountId: 'one', message: '测试' }) })).status, 403)
}))

test('计划开关限制权限并过滤伪造字段，关闭不依赖失效账号，开启检查来源', async () => fixture(async ({ base, calls, settings }) => {
  const route = `${base}/api/workspace/v1/lingxi/campaign/enabled`
  const send = (body: unknown) => fetch(route, {method:'POST',headers,body:JSON.stringify(body)})
  assert.equal((await send({enabled:false})).status,403)
  assert.equal(calls.length,0)
  settings.username = 'admin'
  assert.equal((await send({enabled:'false'})).status,400)
  settings.source = 'source-account'; settings.sourceValid = false
  assert.equal((await send({planId:'weekly',enabled:false,revision:3,owner:'forged',accountIds:['injected']})).status,200)
  assert.deepEqual(calls.at(-1),{owner:'admin-one',method:'POST',route:'/v1/lingxi/campaign/enabled',body:{planId:'weekly',enabled:false,revision:3}})
  assert.equal((await send({enabled:true})).status,403)
  assert.equal(calls.filter(call=>call.route==='/v1/lingxi/campaign/enabled').length,1)
  settings.sourceValid = true
  assert.equal((await send({enabled:true,revision:4})).status,200)
  assert.deepEqual(calls.at(-1).body,{enabled:true,revision:4,accountIds:['one']})
}))

test('每周口令计划允许超过 16 个账号并完整转发账号列表', async () => fixture(async ({ base, calls, settings }) => {
  settings.username = 'ZevinGunn'
  const route = `${base}/api/workspace/v1/lingxi/campaign`
  const campaign = { enabled: true, accountIds: Array.from({ length: 20 }, (_, index) => `account-${index}`), weekdays: [2, 4], startTime: '09:59:59', endTime: '10:00:01', burstCount: 5 }
  assert.equal((await fetch(route, { method: 'POST', headers, body: JSON.stringify(campaign) })).status, 200)
  assert.deepEqual(calls.at(-1).body, campaign)
}))

test('口令入口仅对 ZevinGunn 暴露，其他管理员保留普通工作台权限', async () => fixture(async ({ base, calls, settings }) => {
  const statusRoute = `${base}/api/workspace/v1/status`
  const campaignRoute = `${base}/api/workspace/v1/lingxi/campaign`
  let response = await fetch(statusRoute, { headers })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).data.canManageCommands, false)
  response = await fetch(campaignRoute, { headers })
  assert.equal(response.status, 403)
  assert.equal((await response.json()).errorCode, 'COMMANDS_FORBIDDEN')
  assert.equal(calls.some(call => call.route === '/v1/lingxi/campaign'), false)
  settings.username = 'ZEVINGUNN'
  response = await fetch(statusRoute, { headers })
  assert.equal((await response.json()).data.canManageCommands, true)
  response = await fetch(campaignRoute, { headers })
  assert.equal(response.status, 200)
}))

test('受控公开用户沿用工作台 owner，只有指定公开入口可管理口令', async () => fixture(async ({ base, calls, settings }) => {
  settings.publicActor = true
  const query = '?publicLinkId=9da856cb57ff'
  const status = await fetch(`${base}/api/workspace/v1/status${query}`, { headers })
  assert.equal(status.status, 200)
  assert.equal((await status.json()).data.canManageCommands, true)
  const response = await fetch(`${base}/api/workspace/v1/lingxi/campaign${query}`, { headers })
  assert.equal(response.status, 200)
  assert.equal(calls.at(-1).owner, 'admin-shared')
}))

test('口令日期与单次测试仅转发必要字段，内部推送认领不可由浏览器访问', async () => fixture(async ({ base, calls, settings }) => {
  settings.username = 'ZevinGunn'
  const route = `${base}/api/workspace/v1/lingxi/campaign`
  assert.equal((await fetch(route + '/phrase', { method: 'POST', headers, body: JSON.stringify({ date: '2026-11-19', message: '合成口令', owner: 'attacker', count: 99 }) })).status, 200)
  assert.deepEqual(calls.at(-1).body, { date: '2026-11-19', message: '合成口令' })
  assert.equal((await fetch(route + '/test', { method: 'POST', headers, body: JSON.stringify({ accountId: 'one', message: '测试', burstCount: 5 }) })).status, 200)
  assert.deepEqual(calls.at(-1).body, { accountId: 'one', message: '测试' })
  assert.equal((await fetch(`${base}/api/workspace/v1/notifications/one/claim`, { method: 'POST', headers, body: '{}' })).status, 404)
}))

test('一键测试只允许口令管理员，且不接受浏览器注入的内部参数', async () => fixture(async ({ base, calls, settings }) => {
  settings.username = 'other-admin'
  const route = `${base}/api/workspace/v1/lingxi/campaign/test-all`
  let response = await fetch(route, { method: 'POST', headers, body: JSON.stringify({ owner: 'attacker', accountIds: ['forged'] }) })
  assert.equal(response.status, 403)
  assert.equal((await response.json()).errorCode, 'COMMANDS_FORBIDDEN')
  assert.equal(calls.length, 0)
}))

test('奖品查询校验权限与推送配置，只使用服务端保存的口令和账号', async () => fixture(async ({ base, calls, settings }) => {
  const route = `${base}/api/workspace/v1/lingxi/campaign/query-prizes`
  const body = JSON.stringify({ owner: 'attacker', accountIds: ['forged'], message: '未保存草稿', date: '2026-11-18' })
  assert.equal((await fetch(route, { method: 'POST', headers, body })).status, 403)
  assert.equal(calls.length, 0)
  settings.username = 'ZevinGunn'
  settings.notificationsEnabled = false
  const disabled = await fetch(route, { method: 'POST', headers, body })
  assert.equal(disabled.status, 422)
  assert.equal((await disabled.json()).errorCode, 'NOTIFICATION_DISABLED')
  assert.equal(calls.length, 0)
  settings.notificationsEnabled = true
  assert.equal((await fetch(route, { method: 'POST', headers, body })).status, 200)
  assert.deepEqual(calls, [{ owner: 'admin-one', method: 'POST', route: '/v1/lingxi/campaign/query-prizes', body: {} }])
}))

test('号码池沿用站点身份并拒绝跨站读取', async () => fixture(async ({ base, calls, settings }) => {
  const url = base + '/api/workspace/v1/number-pool?owner=other'
  const result = await fetch(url, { headers })
  assert.equal(result.status, 200)
  assert.deepEqual((await result.json()).data.numbers, [])
  assert.equal(result.headers.get('cache-control'), 'no-store')
  assert.equal(calls[0].owner, 'admin-one')
  assert.equal(calls[0].route, '/v1/number-pool')
  assert.equal((await fetch(url, { headers: { ...headers, Origin: 'https://other.invalid' } })).status, 403)
  settings.authorized = false
  assert.equal((await fetch(url, { headers })).status, 401)
  assert.equal(calls.length, 1)
}))

test('编辑计划只读取当前主体的口令资格，沿用口令管理权限且禁止缓存', async () => fixture(async ({ base, calls, settings }) => {
  const url = base + '/api/workspace/v1/lingxi/campaign/accounts?owner=other'
  assert.equal((await fetch(url, { headers })).status, 403)
  settings.username = 'admin'
  const response = await fetch(url, { headers })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(calls, [{ owner: 'admin-one', method: 'GET', route: '/v1/lingxi/campaign/accounts', body: undefined }])
}))

test('统一目录仅管理员可读取独立模块，公开入口继续隔离', async () => fixture(async ({base, calls, settings}) => {
  const url = base + '/api/workspace/v1/number-pool?includeModules=true'
  settings.username = 'admin'
  assert.equal((await fetch(url, {headers})).status, 200)
  assert.equal(calls[0].route, '/v1/admin-number-pool')
  settings.publicActor = true
  assert.equal((await fetch(url, {headers})).status, 200)
  assert.equal(calls[1].route, '/v1/number-pool')
}))

test('HAR 按接口分组时按请求时间恢复顺序，重复过滤保持一致', () => {
  const records = [1,0].map(index => ({startedDateTime:'2026-12-13T23:14:2'+index+'+08:00',
    request:{url:MOBILE_CAPTURE_ORIGIN+MOBILE_CAPTURE_PATHS[index],method:'POST',postData:{text:String(index)}},
    response:{status:200,content:{text:'fixture'}}}))
  const filtered = filterWorkspaceCapture({log:{entries:records}})
  assert.deepEqual(filtered.capture.log.entries.map(e=>e.request.postData.text), ['0','1'])
  assert.deepEqual(filterWorkspaceCapture(filtered.capture).capture, filtered.capture)
  assert.equal(records[0].request.postData.text,'1')
})

test('口令计划编号与版本只在当前拥有者内转发，忽略伪造的身份和执行参数', async () => fixture(async ({ base, calls, settings }) => {
  settings.username = 'ZevinGunn'
  const route = base + '/api/workspace/v1/lingxi/campaign'
  const planId = 'a'.repeat(32)
  for (const [path, fields] of Object.entries({
    '': { name: '午间任务', runDate: '2026-12-18', intervalMs: 600, phrase: { date: '2026-12-18', message: '合成内容', revision: 0 }, planId, revision: 3, accountIds: ['one'] },
    '/phrase-for-date': { planId, date: '2026-12-18' },
    '/phrase': { planId, revision: 2, date: '2026-12-14', message: '合成口令' },
    '/query-prizes': { planId }, '/test-all': { planId, phraseDate: '2026-12-18', phraseRevision: 1, revision: 3 },
  })) {
    const r = await fetch(route + path, { method: 'POST', headers, body: JSON.stringify({ ...fields, owner:'other', taskIds:['other'] }) })
    assert.equal(r.status, 200)
    assert.equal(calls.at(-1).owner,'admin-one')
    assert.deepEqual(calls.at(-1).body,fields)
  }
}))

test('口令历史分页保留管理员授权和账号主体，只透传筛选参数', async () => fixture(async ({ base, calls, settings }) => {
  const url = base + '/api/workspace/v1/lingxi/campaign?view=runs&limit=5&owner=ignored'
  assert.equal((await fetch(url, { headers })).status, 403)
  assert.equal(calls.length, 0)
  settings.username = 'admin'
  assert.equal((await fetch(url, { headers })).status, 200)
  assert.deepEqual(calls.at(-1), { owner: 'admin-one', method: 'POST', route: '/v1/lingxi/campaign/read', body: { view: 'runs', limit: '5' } })
  assert.equal((await fetch(url + '&limit=50', { headers })).status, 400)
}))

test('共享账号删除仅限同源主管理员，绑定目录快照并核对移除结果', async () => fixture(async ({ base, calls, settings }) => {
  const id = 'a'.repeat(32), version = 'b'.repeat(32)
  const del = (origin = base, value = version, key = id) => fetch(base + '/api/workspace/v1/number-pool/' + key, {
    method: 'DELETE', headers: { ...headers, Origin: origin }, body: JSON.stringify({ version: value, owner: 'other', ids: ['extra'] }),
  })
  assert.equal((await del()).status, 403)
  settings.username = 'admin'
  settings.publicActor = true
  assert.equal((await del()).status, 403)
  settings.publicActor = false
  assert.equal((await del('https://other.invalid')).status, 403)
  assert.equal((await del('')).status, 403)
  assert.equal((await del(base, '')).status, 400)
  assert.equal((await del(base, version, '1234')).status, 400)
  assert.equal(calls.length, 0)
  assert.equal((await del()).status, 200)
  assert.deepEqual(calls, [{ owner: 'admin-one', method: 'DELETE', route: '/v1/admin-number-pool/' + id, body: { version } }])
  settings.unconfirmed = true
  assert.equal((await del()).status, 503)
}))

test('仅显式手机缓存核验允许刷新 App，限制主体、账号版本与转发字段', async () => fixture(async ({base, calls, settings}) => {
  const post = (body: unknown) => fetch(base + '/api/workspace/v1/accounts/one/refresh', {
    method: 'POST', headers, body: JSON.stringify(body),
  })
  assert.equal((await post({verifyMobileSession: true, revision: 0})).status, 400)
  assert.equal(calls.filter(c => c.method === 'POST').length, 0)
  assert.equal((await post({verifyMobileSession: 'true', revision: 2})).status, 200)
  assert.deepEqual(calls.at(-1).body, {})
  const verify = {verifyMobileSession: true, revision: 2}
  assert.equal((await post({...verify, owner: 'other', appVerifiedAt: 'forged', cookie: 'private'})).status, 200)
  assert.deepEqual(calls.at(-1), {owner: 'admin-one', method:'POST', route:'/v1/accounts/one/refresh', body:verify})
  settings.source = 'revoked'
  settings.sourceValid = false
  assert.equal((await post(verify)).status, 403)
  assert.equal(calls.filter(c => c.method === 'POST').length, 2)
}))

test('单号、批量和重新核验都由本地管理员身份决定共享范围，验证码发送和预览没有副作用', async () => fixture(async ({ base, calls, settings }) => {
  settings.username = 'admin'
  const post = async (path: string, body: object) => {
    const response = await fetch(base + '/api/workspace/v1/' + path, { method: 'POST', headers, body: JSON.stringify(body) })
    assert.equal(response.status, 200)
    return calls.at(-1).body
  }
  const har = { capture: captureFixture(), selectionId:'b'.repeat(32) }
  const sms = { phone:'19900000000', attemptId:'example', code:'123456' }
  assert.equal((await post('auth/sms', sms)).syncModules, undefined)
  assert.equal((await post('accounts/import-har/preview', har)).syncModules, undefined)
  const single = await post('accounts/import-har', har)
  assert.equal(single.syncModules, true)
  assert.equal(single.verifyMobileSession, true)
  const pending = await post('accounts/import-har', { ...har, deferVerification: true })
  assert.equal(pending.syncModules, true)
  assert.equal(pending.verifyMobileSession, undefined)
  assert.deepEqual(await post('auth/login', { ...sms, workspaceOwner:'spoof' }), { ...sms, syncModules:true })
  assert.deepEqual(await post('accounts/one/refresh', {}), { syncModules:true })
  settings.publicActor = true
  assert.equal((await post('accounts/import-har', har)).syncModules, undefined)
  assert.deepEqual(await post('auth/login', { ...sms, syncModules:true }), sms)
  assert.deepEqual(await post('accounts/one/refresh', { syncModules:true }), {})
}))

test('账号中心代理只向凭据写入路径发送可信账号归属，内部会话接口不公开', async t => {
  const upstream = express().use((req, res) => res.json({ owner: req.header('x-module-owner') })).listen(0, '127.0.0.1')
  await new Promise<void>(resolve => upstream.once('listening', resolve))
  t.after(() => { upstream.close() })
  const app = express()
  app.use('/module', moduleRouter(async () => ({ id: 'owner', username: 'admin', role: 'super_admin' }) as any,
    { port: (upstream.address() as any).port, key: 'test-key' }))
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  t.after(() => { server.close() })
  const origin = 'http://127.0.0.1:' + (server.address() as any).port
  const post = (path: string) => fetch(origin + '/module/' + path, { method:'POST', headers: { origin, 'x-module-owner':'forged' } })
  for (const path of ['api/accounts/sms/login','api/accounts/import-har','api/logins/import-ios']) {
    assert.deepEqual(await (await post(path)).json(), {owner:'owner'})
  }
  assert.deepEqual(await (await post('api/accounts/sms/send')).json(), {})
  assert.equal((await post('internal/accounts/import-session')).status, 403)
  assert.equal((await post('%69nternal/accounts/import-session')).status, 403)
})
