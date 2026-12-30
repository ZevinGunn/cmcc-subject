import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WorkspaceCampaignScheduler } from '../services/workspace/campaignScheduler.js'
import type { WorkspaceGateway } from '../services/workspace/gateway.js'

test('提醒与结果推送原子认领，禁用管理员不能接收，不确定的发送不重试', async () => {
  const calls: any[] = [], sent: any[] = []
  const notices = ['one', 'disabled'].map(owner => ({ owner, id: `notice-${owner}`, title: '灵犀口令发送结果', content: '138****0000 | 09:59:59 | 10:00:02 | 合成回复' }))
  const claimed = new Set<string>()
  const gateway: WorkspaceGateway = {
    enabled: () => true,
    async json(owner, method, route, body) {
      calls.push({ owner, method, route, body })
      if (route === '/internal/notifications') return { notifications: notices } as any
      if (route.endsWith('/claim')) {
        const wasClaimed = claimed.has(route); claimed.add(route)
        return { claimed: !wasClaimed } as any
      }
      return {} as any
    },
    async stream() { throw new Error('unused') },
  }
  const scheduler = new WorkspaceCampaignScheduler(gateway, async id => ({ id, disabledAt: id === 'disabled' ? 'yes' : undefined }) as any, async notice => { sent.push(notice); throw new Error('connection lost') }, () => true)
  await scheduler.poll(); await scheduler.notify(); await scheduler.notify()
  assert.equal(sent.length, 1)
  assert.deepEqual(Object.keys(sent[0]).sort(), ['content', 'title'])
  assert.equal(calls.filter(call => call.route.endsWith('/finish')).length, 1)
  assert.equal(calls.find(call => call.route.endsWith('/finish')).body.submitted, false)
  assert.equal(calls.filter(call => call.owner === 'disabled').length, 0)
})

test('后台转发保留手动推送来源，自动通知默认遵守免打扰', async () => {
  const sent: any[] = []
  const gateway: WorkspaceGateway = {
    enabled: () => true,
    async json(_owner, _method, route) {
      if (route === '/internal/notifications') return { notifications: [
        { id: 'manual', owner: 'one', title: '手动测试', content: '结果', manual: true },
        { id: 'automatic', owner: 'one', title: '自动任务', content: '结果' },
      ] } as any
      if (route.endsWith('/claim')) return { claimed: true } as any
      return {} as any
    },
    async stream() { throw new Error('unused') },
  }
  const scheduler = new WorkspaceCampaignScheduler(gateway, async () => ({ id: 'one' }) as any, async notice => { sent.push(notice); return true }, () => true)
  await scheduler.notify()
  assert.equal(sent.length, 2)
  assert.equal(sent[0].manual, true)
  assert.equal(sent[1].manual, undefined)
})

test('只有口令预热和正式任务结果带夜间即时通知类型', async () => {
  const sent: any[] = []
  const scheduler = new WorkspaceCampaignScheduler({
    enabled: () => true,
    async json(_owner, _method, route) {
      if (route === '/internal/notifications') return { notifications:
        ['warmup-1', 'weekly-1', 'plan-1', 'test-run-1', 'daily-1'].map(id =>
          ({ owner: 'one', id, title: '灵犀口令发送结果', content: '合成示例' })) } as any
      return { claimed: true } as any
    },
    async stream() { throw new Error('unused') },
  }, async id => ({ id }) as any, async value => { sent.push(value); return true }, () => true)
  await scheduler.notify()
  assert.deepEqual(sent.map(n => n.commandNotice), ['warmup', 'result', undefined, undefined, undefined])
  assert.ok(sent.every(n => !n.manual))
})

test('推送被停用时保持待发状态，轮询不能重入', async () => {
  let resolveTick!: () => void, ticks = 0
  const gateway: WorkspaceGateway = {
    enabled: () => true,
    async json(_owner, _method, route) {
      assert.equal(route, '/internal/campaigns')
      ticks++
      await new Promise<void>(resolve => { resolveTick = resolve })
      return {} as any
    },
    async stream() { throw new Error('unused') },
  }
  const scheduler = new WorkspaceCampaignScheduler(gateway, async () => null as any, async () => { throw new Error('must not send') }, () => false)
  const pending = scheduler.poll()
  await scheduler.poll()
  assert.equal(ticks, 1)
  resolveTick(); await pending
})

test('推送失败原因写入统一通知记录', async () => {
  const calls: any[] = []
  const gateway: WorkspaceGateway = {
    enabled: () => true,
    async json(owner, method, route, body) {
      calls.push({ owner, method, route, body })
      if (route === '/internal/notifications') return { notifications: [{ id: 'one', owner: 'one', title: '测试', content: '通知' }] } as any
      if (route.endsWith('/claim')) return { claimed: true } as any
      return {} as any
    },
    async stream() { throw new Error('unused') },
  }
  const scheduler = new WorkspaceCampaignScheduler(gateway, async () => ({ id: 'one' }) as any, async () => ({ accepted: false, message: 'PushPlus 未受理（业务码 999）' }), () => true)
  await scheduler.notify()
  const finish = calls.find(call => call.route.endsWith('/finish'))
  assert.equal(finish.body.submitted, false)
  assert.equal(finish.body.deliveryMessage, 'PushPlus 未受理（业务码 999）')
})

test('慢推送不阻塞新一轮计划生成', async () => {
  let finishSend!: () => void, ticks = 0
  const gateway: WorkspaceGateway = {
    enabled: () => true,
    async json(_owner, _method, route) {
      if (route === '/internal/campaigns') { ticks++; return {} as any }
      if (route === '/internal/notifications') return { notifications: [{ id: 'one', owner: 'one', title: '测试', content: '合成通知' }] } as any
      if (route.endsWith('/claim')) return { claimed: true } as any
      return {} as any
    },
    async stream() { throw new Error('unused') },
  }
  const scheduler = new WorkspaceCampaignScheduler(gateway, async () => ({ id: 'one' }) as any, async () => { await new Promise<void>(resolve => { finishSend = resolve }); return true }, () => true)
  const sending = scheduler.notify()
  await new Promise(resolve => setImmediate(resolve))
  await scheduler.poll(); await scheduler.poll()
  assert.equal(ticks, 2)
  finishSend(); await sending
})

test('每日主票据检测复用管理员权限，慢检测不阻塞口令调度并防止重入', async () => {
  const calls: string[] = []
  let finish!: () => void
  const gateway: WorkspaceGateway = {
    enabled: () => true,
    async json(owner, _method, route) {
      calls.push(`${owner}:${route}`)
      if (route === '/internal/credential-health/due') return { owners: ['active', 'disabled'] } as any
      if (route === '/v1/credential-health/run') await new Promise<void>(resolve => { finish = resolve })
      return {} as any
    },
    async stream() { throw new Error('unused') },
  }
  const scheduler = new WorkspaceCampaignScheduler(gateway, async id => ({ id, disabledAt: id === 'disabled' ? 'yes' : undefined }) as any)
  const checking = scheduler.checkCredentials()
  await new Promise(resolve => setImmediate(resolve))
  await scheduler.checkCredentials()
  await scheduler.poll()
  assert.equal(calls.filter(value => value.endsWith('/internal/credential-health/due')).length, 1)
  assert.ok(calls.includes(':/internal/campaigns'))
  finish(); await checking
  assert.ok(calls.includes('active:/v1/credential-health/run'))
  assert.ok(!calls.includes('disabled:/v1/credential-health/run'))
})

test('整分测试的提前派发时间只用于进入等待，超过 16 个账号可按实际数量同时预热', async () => {
  const { WorkspaceScheduler } = await import('../services/workspace/scheduler.js')
  const dueAt = new Date(Date.now() + 5000).toISOString()
  let prepared = 0, release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  const gateway: WorkspaceGateway = {
    enabled: () => true,
    async json(_owner, _method, route) {
      if (route === '/internal/due') return { tasks: Array.from({ length: 20 }, (_, i) => ({ id: `t${i}`, owner: 'admin', account_id: `a${i}`, dueAt, dispatchAt: new Date(Date.parse(dueAt) - 2000).toISOString() })) } as any
      if (route.startsWith('/v1/accounts/')) return { account: {} } as any
      if (route.endsWith('/prepare')) { prepared++; await blocked }
      return {} as any
    },
    async stream() { throw new Error('unused') },
  }
  const scheduler = new WorkspaceScheduler(gateway, async () => ({ id: 'admin' }) as any)
  try {
    await scheduler.poll()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(prepared, 20)
  } finally { release(); await scheduler.idle(); scheduler.close() }
})

test('每日活动汇总只允许本机主管理员，按北京时间到午间再读取当日业务', async () => {
  const requests: any[] = [], days: string[] = []
  const scheduler = new WorkspaceCampaignScheduler({
    enabled: () => true,
    async json(owner, method, path, body) { requests.push({ owner, method, path, body }); return {} as any },
    async stream() { throw new Error('unused') },
  })
  const noon = Date.parse('2026-12-29T04:00:00Z')
  const read = async (day: string) => { days.push(day); return [{ id: 'a', slug: 'qqt', state: 'done' }] }
  const admin = { id: 'owner', username: 'admin', role: 'super_admin' }
  for (const invalid of [{ role: 'admin' }, { username: 'other' }, { disabledAt: 'yes' }, { id: 'portal:a' }]) {
    await scheduler.activityReports(async () => ({ ...admin, ...invalid }) as any, read, noon)
  }
  assert.equal(requests.length, 0)
  for (const tick of [noon - 1, noon, noon + 30000, noon + 86400000]) {
    await scheduler.activityReports(async () => admin as any, read, tick)
  }
  assert.deepEqual(days, ['2026-12-29', '2026-12-30'])
  assert.deepEqual(requests[0], { owner: 'owner', method: 'POST', path: '/internal/activity-reports', body: { legacy: [] } })
  assert.equal(requests[1].body.legacy[0].state, 'done')
})
