import assert from 'node:assert/strict'
import test from 'node:test'
import { bjDay, datePlus, forDay, nextTime, type Plan } from '../v2/lib/panelDates'

const plan: Plan = {
  key: 'test',
  source: 'weekly',
  href: '#',
  enabled: true,
  name: '演示计划',
  at: '09:49:57.500',
  days: [2, 4],
}
test('北京时间跨日，周计划在触发时刻后预告下一次', () => {
  const now = Date.parse('2026-12-21T16:00:00Z')
  assert.equal(bjDay(now - 1), '2026-12-21')
  assert.equal(bjDay(now), '2026-12-22')
  assert.equal(nextTime(plan, now), '2026-12-22 09:49:57.500')
  assert.equal(nextTime(plan, Date.parse('2026-12-22T01:49:57.500Z')), '2026-12-24 09:49:57.500')
  assert.equal(datePlus('2026-12-31', 1), '2027-01-01')
})
test('单次日期优先于星期，过期和暂停计划不预告，日历保留停用项', () => {
  const once = { ...plan, date: '2026-12-23' }
  const off = { ...once, key: 'off', enabled: false, at: '08:00' }
  assert.equal(nextTime(once, Date.parse('2026-12-24T00:00:00Z')), undefined)
  assert.equal(nextTime(off, Date.parse('2026-12-22T00:00:00Z')), undefined)
  assert.deepEqual(forDay([once, off, plan], '2026-12-23'), [off, once])
})
test('跨时区显示与实际本地日期一致，夏令时和无效时区不产生虚假执行', () => {
  const utc = { ...plan, timezone: 'UTC', at: '23:30', days: undefined }
  assert.equal(forDay([utc], '2026-12-23')[0].at, '07:30')
  assert.equal(nextTime(utc, Date.parse('2026-12-22T23:29:00Z')), '2026-12-23 07:30')
  assert.equal(forDay([{ ...utc, timezone: 'America/New_York', at: '02:30' }], '2026-03-08').length, 0)
  assert.equal(forDay([{ ...utc, timezone: 'Invalid/Zone' }], '2026-12-23').length, 0)
})
