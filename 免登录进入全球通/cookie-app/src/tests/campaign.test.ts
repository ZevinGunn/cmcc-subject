import assert from 'node:assert/strict'
import test from 'node:test'
import {
  campaignTiming, campaignRoster, planProblem, shiftStart, windowHint, type CampaignSettings,
} from '../v2/lib/campaign'
import { readCounts } from '../v2/lib/activityAvailability'

const settings: CampaignSettings = {
  enabled: true, accountIds: ['a'], weekdays: [7],
  startTime: '23:59:57.500', endTime: '00:00:02.500', burstCount: 6,
}

test('北京时间周日跨周，整点后仍归属前一天，结束时刻不计入', () => {
  const start = Date.parse('2026-12-27T23:59:57.500+08:00')
  const now = '2026-12-28T00:00:02.499+08:00'
  assert.deepEqual(campaignTiming(settings, now), { start, end: start + 5000, status: '即将开始' })
  const end = '2026-12-28T00:00:02.500+08:00'
  assert.equal(campaignTiming(settings, end).start, Date.parse('2027-01-03T23:59:57.500+08:00'))
  assert.equal(campaignTiming({ ...settings, runDate: '2026-12-27' }, end).status, '已结束')
})

test('移动开始时间保留合法跨度，跨天预热与计划校验使用相同的时间窗口', () => {
  const shifted = shiftStart(settings, '00:01:00.000')
  assert.equal(shifted.endTime, '00:01:05.000')
  assert.match(windowHint(shifted), /前一日 23:51:00.000 预热/)
  assert.match(windowHint(settings), /次日 00:00:02.500 结束/)
  const now = '2026-12-27T12:00:00+08:00'
  assert.match(planProblem({ ...settings, intervalMs: 1000 }, now)!, /最后一次须早于结束/)
  assert.equal(planProblem({ ...settings, intervalMs: 999 }, now), undefined)
  assert.match(planProblem({ ...settings, accountIds: [] }, now)!, /请选择参与账号/)
})

test('口令选中号码跟随同组首个有效来源，保留勾选顺序，禁用、删除和同掩码异号不迁移', () => {
  const source = (id: string, eligible = true) => ({id, eligible, canVerify: !eligible, reason: eligible ? null : 'App 登录状态待确认'})
  const pool = {checkedAt: '2026-12-30T03:30:00+08:00', numbers: [
    {phoneMasked: '199****0001', sources: [source('a'), source('b')]},
    {phoneMasked: '199****0001', sources: [source('c', false), source('d')]},
    {phoneMasked: '199****0002', sources: [source('e', false)]},
  ]}
  const original = new Set(['a', 'c', 'e'])
  const roster = campaignRoster(pool, ['b', 'c'], original)
  assert.deepEqual(roster.ids, ['a', 'd'])
  assert.equal(roster.originalAvailable, 2)
  assert.deepEqual(roster.selectedIds, ['a', 'd'])
  assert.deepEqual(roster.pending, [])
  const rotated = campaignRoster(pool, ['c', 'a', 'b', 'e', 'deleted'], original)
  assert.deepEqual(rotated.selectedIds, ['d', 'a'])
  assert.deepEqual(rotated.pending.map(a => a.id), ['e'])
  // 原来源被停用或已删除时，服务端不返回该 ID，即使掩码一致也不可恢复勾选。
  const mixed = { ...pool, numbers: [{ phoneMasked:'199****0001', sources: [source('b')] }] }
  assert.deepEqual(campaignRoster(mixed, ['a'], original).selectedIds, [])
  assert.deepEqual(campaignRoster(mixed, ['a'], original).pending, [])
  pool.numbers[0].sources.reverse()
  assert.deepEqual(campaignRoster(pool, ['b', 'c'], original).ids, ['b', 'd'])
  assert.deepEqual(campaignRoster(pool, [], original).ids, ['b', 'd'])
  assert.deepEqual(campaignRoster(pool, [], original).selectedIds, [])
  pool.numbers[1].sources[0] = source('c')
  assert.deepEqual(campaignRoster(pool, ['b', 'c'], original).selectedIds, ['b', 'c'])
})

test('工作台授权仅查询计数，拒绝不完整响应，保留请求取消信号', async t => {
  const signal = new AbortController().signal
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ available: 0, total: 3 }))
  assert.deepEqual(await readCounts(signal), { available: 0, total: 3 })
  assert.deepEqual(fetch.mock.calls[0].arguments, ['/api/modules/cmcc-1/api/activity-account-counts', { cache: 'no-store', signal }])
  fetch.mock.mockImplementation(async () => Response.json({ available: '0' }))
  await assert.rejects(readCounts(signal), /工作台授权数量格式错误/)
})
