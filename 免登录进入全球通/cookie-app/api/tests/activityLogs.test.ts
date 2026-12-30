import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Prisma, PrismaClient } from '@prisma/client'
import { getPanelLogs, isPanelLogSlug, observeLuckyOperation } from '../services/activityLogs.js'
import { encryptJson } from '../services/cryptoBox.js'
import { LuckyThreeDayError, type LuckySignStatus } from '../services/luckyThreeDay.js'

const event = { at: new Date('2026-12-29T16:00:00.123Z'), phoneMasked: '199****1234', key: 'private-db-key',
  message: 'private', action: 'lucky_three_day.sign', status: 'info' }
function db(rows: unknown[], inspect?: (query: Prisma.Sql) => void) {
  return { $queryRaw: async (query: Prisma.Sql) => { inspect?.(query); return rows } } as Pick<PrismaClient, '$queryRaw'>
}

test('三日签按回查确认，区分未提交、已发起后超时、受理待核实及授权异常', async () => {
  const receipts = []
  const write = async log => { receipts.push(log) }
  const sign: LuckySignStatus = { taskId: 1, signToday: true, rewards: [], accumulateCount: 1, limitCount: false, pushStatus: 1 }
  const result = { resultCode: '0', success: true, message: 'private', data: { phone: '19900001234' } }
  for (const signToday of [true, false]) {
    const response = await observeLuckyOperation('sign', 'a', 'r', async submit => {
      submit()
      return { reused: true, value: { result, sign: { ...sign, signToday } } }
    }, write)
    assert.equal(response.value.result, result)
  }
  for (const code of ['ALREADY_SIGNED', 'SESSION_EXPIRED', 'TIMEOUT', 'UPSTREAM_-500']) {
    const failure = new LuckyThreeDayError('private', code)
    await assert.rejects(observeLuckyOperation('sign', 'a', 'r', async submit => {
      if (code === 'TIMEOUT' || code.startsWith('UPSTREAM_')) submit()
      throw failure
    }, write), error => error === failure)
  }
  await observeLuckyOperation('confirm', 'a', 'r', async submit => { submit(); return { reused: false, value: result } }, write)
  assert.doesNotMatch(JSON.stringify(receipts), /private|19900001234/)
  const previous = process.env.CMCC_DB_ENCRYPTION_KEY
  process.env.CMCC_DB_ENCRYPTION_KEY = Buffer.alloc(32, 1).toString('base64')
  try {
    const rows = receipts.map((entry, index) => ({ ...event, action: entry.action, key: 'private' + index, meta: encryptJson(entry.meta) }))
    const { records } = await getPanelLogs('lucky-three-day', '', '', 1, db(rows))
    assert.deepEqual(records.map(r => r.state), ['done', 'unknown', 'done', 'auth', 'unknown', 'failed', 'pending'])
    assert.deepEqual(records.map(r => r.submitted), [true, true, false, false, true, true, true])
    assert.equal(records[5].code, '-500')
    assert.equal(records[0].at, '2026-12-30T00:00:00.123+08:00')
    assert.doesNotMatch(JSON.stringify(records), /private|19900001234/)
  } finally {
    if (previous === undefined) delete process.env.CMCC_DB_ENCRYPTION_KEY
    else process.env.CMCC_DB_ENCRYPTION_KEY = previous
  }
})

test('日志写入不可用不改变业务结果，损坏的回执也不会影响整页', async () => {
  const value = { success: true, resultCode: '0', message: 'private' }
  const reply = await observeLuckyOperation('confirm', 'a', 'r', async () => ({ reused: true, value }),
    async () => { throw new Error('unavailable') })
  assert.equal(reply.value, value)
  const { records } = await getPanelLogs('lucky-three-day', '', '', 1, db([{ ...event, meta: 'private' }]))
  assert.equal(records[0].state, 'unknown')
  assert.doesNotMatch(JSON.stringify(records), /private/)
})

test('全局日志按业务动作、北京时间及尾号过滤，分页前不按掩码去重', async () => {
  const rows = Array.from({ length: 201 }, (_, i) => ({ ...event, key: 'private-' + i,
    status: 'failed', action: 'global_telecom_daily', message: '今日签到已确认完成；private；盲盒抽奖 1 次，private' }))
  const page = await getPanelLogs('global-telecom', '1234', '2026-12-30', 2, db(rows, sql => {
    assert.match(sql.sql, /UNION ALL/)
    assert.doesNotMatch(sql.sql, /INSERT|UPDATE|DELETE|1234/)
    assert.ok(sql.values.includes('1234'))
    assert.ok(sql.values.includes(200))
    assert.ok(sql.values.includes(201))
    assert.ok(sql.values.includes('global_telecom_daily'))
    assert.ok(!sql.values.includes('yunpan_activate'))
  }))
  assert.ok(page.hasMore)
  assert.equal(new Set(page.records.map(row => row.id)).size, 200)
  assert.equal(page.records[0].state, 'failed')
  assert.match(page.records[0].detail, /今日签到已确认完成.*盲盒抽奖 1 次/)
  assert.doesNotMatch(JSON.stringify(page), /private/)
})

test('云盘只展示入口签发和云盘会话核验，不推断站外领取状态', async () => {
  const row = { ...event, action: 'yunpan.sso_link.generate', message: 'capp' }
  const { records } = await getPanelLogs('cloud-drive', '', '', 1,
    db([row, { ...row, key: 'private-2', status: 'warn' }], sql => {
      assert.match(sql.sql, /message = 'capp'/)
      assert.ok(sql.values.includes('yunpan_activate'))
      assert.ok(!sql.values.includes('global_telecom_daily'))
    }))
  assert.match(records[0].detail, /站外参与结果未知/)
  assert.equal(records[1].state, 'failed')
  assert.equal(isPanelLogSlug('constructor'), false)
  for (const args of [['all', '', ''], ['cloud-drive', '12345', ''], ['global-telecom', '', '2026-02-29']]) {
    await assert.rejects(getPanelLogs(args[0], args[1], args[2], 1, db([])))
  }
})

test('盲盒批量领取回执以实际回查为准，零确认或部分确认不当作成功', async () => {
  const action = 'global_telecom.blind_box.complete-all'
  const rows = ['完成 0/3 项；private', '完成 1/3 项；private', '完成 2/3 项', '已核验完成 3 项盲盒任务',
    '当前可完成的盲盒任务已完成，未开放任务暂不提交', 'private'].map((message, i) =>
    ({ ...event, action, message, status: i === 2 ? 'warn' : 'info' }))
  const page = await getPanelLogs('global-telecom', '', '', 1, db(rows))
  assert.deepEqual(page.records.map(row => row.state), ['unknown', 'unknown', 'unknown', 'done', 'skipped', 'unknown'])
  assert.match(page.records[0].detail, /0\/3/)
  assert.match(page.records[2].detail, /2\/3/)
  assert.doesNotMatch(JSON.stringify(page), /private/)
})

test('全球通授权异常可区分，超时与限流保留待核实且不显示原始错误', async () => {
  const rows = ['GLOBAL_TELECOM_SESSION_REQUIRED', 'GLOBAL_TELECOM_AUTH_INVALID', 'UPSTREAM_TIMEOUT',
    'GLOBAL_TELECOM_RATE_LIMIT', 'GLOBAL_TELECOM_UPSTREAM_ERROR', 'private']
    .map(message => ({ ...event, action: 'global_telecom.sign', status: 'warn', message }))
  const page = await getPanelLogs('global-telecom', '', '', 1, db(rows))
  assert.deepEqual(page.records.map(row => row.state), ['auth', 'auth', 'unknown', 'unknown', 'unknown', 'unknown'])
  assert.equal(page.records[0].submitted, false)
  assert.equal(page.records[2].submitted, undefined)
  assert.doesNotMatch(JSON.stringify(page), /private/)
})
