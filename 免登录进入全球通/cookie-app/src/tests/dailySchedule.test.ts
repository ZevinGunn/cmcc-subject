import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dailyScheduleNext } from '../v2/lib/dailySchedule.js'
import { scheduleNeedsSspid } from '../../shared/taskSchedule.js'

test('按计划时区预告下一次时间，跨日与暂停不冒充已触发', () => {
  const plan = { enabled: true, times: ['22:00', '08:45'], timezone: 'Asia/Shanghai' }
  const at = Date.parse('2026-12-31T09:00:00+08:00')
  assert.equal(dailyScheduleNext(plan, at), '2026-12-31 22:00')
  assert.equal(dailyScheduleNext(plan, Date.parse('2026-12-31T22:00:00+08:00')), '2027-01-01 08:45')
  assert.equal(dailyScheduleNext({ ...plan, timezone: 'UTC' }, at), '2026-12-31 16:45')
  assert.equal(dailyScheduleNext({ ...plan, timezone: 'invalid' }, at), undefined)
  assert.equal(dailyScheduleNext({ ...plan, enabled: false }, at), undefined)
  assert.equal(dailyScheduleNext({ ...plan, times: ['25:00'] }, at), undefined)
  assert.deepEqual(plan.times, ['22:00', '08:45'])
})

test('跳过夏令时切换丢失的分钟', () => {
  const plan = { enabled: true, times: ['02:30'], timezone: 'America/New_York' }
  assert.equal(dailyScheduleNext(plan, Date.parse('2026-03-08T01:40:00-05:00')), '2026-03-09 14:30')
})

test('创建、更新和启停共用必填规则', () => {
  assert.equal(scheduleNeedsSspid('cmcc_auto_checkin'), false)
  assert.equal(scheduleNeedsSspid('global_telecom_daily'), false)
  assert.equal(scheduleNeedsSspid('query_info'), true)
  assert.equal(scheduleNeedsSspid('refresh_and_sign'), true)
  assert.equal(scheduleNeedsSspid('unknown'), true)
})
