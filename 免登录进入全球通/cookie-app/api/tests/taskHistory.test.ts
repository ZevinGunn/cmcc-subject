import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { PrismaClient } from '@prisma/client'
import { InvalidTaskFilter, taskExportPage, taskFilters, taskHistory, taskOverview } from '../services/taskHistory.js'
import { exportItems, taskReport } from '../../src/v2/lib/taskReport.js'
import { historyRequest } from '../../src/v2/lib/taskHistory.js'

test('任务搜索校验枚举、日期及分页位置，不接受非法输入', () => {
  for (const invalid of [{ status: 'constructor' }, { day: '2026-02-29' }, { before: 'not-a-cursor' },
    { suffix: 'abc1' }, { q: ['test'] }, { types: 'bad%' }]) {
    assert.throws(() => taskFilters(invalid), InvalidTaskFilter)
  }
  const params = new URL(historyRequest({ status: 'all', q: '维护' }), 'http://localhost').searchParams
  assert.ok(params.get('types')?.includes('ck_maintenance'))
})

test('导出仅包含任务统计，不包含号码、账号、用户文字或公式', () => {
  const csv = taskReport([{
    type: 'sign', status: 'success', id: 'unlisted-id', source: 'manual', scopeType: 'account',
    message: '=danger', currentLabel: '199****1234', scopeId: 'unlisted-id', totalCount: 1,
    completedCount: 1, failedCount: 0, successCount: 1, skippedCount: 0,
    createdAt: '2026-02-28T16:00:00Z', updatedAt: '2026-02-28T16:00:01Z', items: [],
  }])
  assert.doesNotMatch(csv, /danger|1234|unlisted-id/)
  assert.match(csv, /全球通签到/)
})

test('逐号导出只含序号和尾号，取消后丢弃所有部分结果', async () => {
  const task = {
    type: 'sign', status: 'success', id: 'not-for-export', source: 'manual', scopeType: 'account',
    totalCount: 101, completedCount: 101, failedCount: 0, successCount: 101, skippedCount: 0,
    createdAt: '2026-02-28T16:00:00Z', updatedAt: '2026-02-28T16:00:01Z',
    items: Array.from({ length: 101 }, (_, i) => ({ id: 'item-' + i, status: 'success' as const, orderIndex: i,
      accountId: 'not-for-export', accountLabel: i ? '=danger' : '19900001234', message: 'sensitive',
      startedAt: '2026-02-28T16:00:00Z', finishedAt: '2026-02-28T16:00:00.096Z' })),
  } as const
  const controller = new AbortController()
  const report = await exportItems(task, { signal: controller.signal, progress: () => {} })
  const body = await report.text()
  assert.doesNotMatch(body, /not-for-export|danger|sensitive|19900001234|item-/)
  assert.match(body, /1234/)
  assert.match(body, /2026-03-01 00:00:00.096/)
  assert.match(body, /96 ms/)
  const progress: number[] = []
  await assert.rejects(exportItems(task, { signal: controller.signal, progress: n => {
    progress.push(n)
    controller.abort()
  } }))
  assert.deepEqual(progress, [100])
})

// 使用临时 Unix 套接字和全新数据目录。没有 PostgreSQL 工具链时仅跳过本集成用例。
const pg = [process.env.TASK_TEST_PG_BIN, '/opt/homebrew/opt/postgresql@16/bin',
  ...(process.env.PATH || '').split(':')].find(path => path && existsSync(join(path, 'initdb')))
test('独立统计、跨日边界、成功项、游标及全历史筛选', {
  skip: !pg || process.getuid?.() === 0 ? '需要非 root 用户的本机 PostgreSQL 工具链' : false,
}, async () => {
  const tmp = mkdtempSync('/tmp/task-review-')
  const data = join(tmp, 'data')
  const bin = (name: string) => join(pg!, name)
  const url = 'postgresql://test@localhost:5432/postgres?host=' + encodeURIComponent(tmp)
  const db = new PrismaClient({ datasourceUrl: url })
  let started = false
  try {
    execFileSync(bin('initdb'), ['-D', data, '-U', 'test', '-A', 'trust', '--no-locale', '-E', 'UTF8'])
    execFileSync(bin('pg_ctl'), ['-D', data, '-l', join(tmp, 'output'), '-o', "-h '' -k " + tmp + " -p 5432", '-w', 'start'])
    started = true
    const schema = execFileSync('node_modules/.bin/prisma', ['migrate', 'diff', '--from-empty',
      '--to-schema-datamodel', 'prisma/schema.prisma', '--script'], { env: { ...process.env, DATABASE_URL: url, CHECKPOINT_DISABLE: '1' } })
    execFileSync(bin('psql'), ['-X', '-h', tmp, '-p', '5432', '-U', 'test', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'], { input: schema })
    const now = new Date('2026-12-24T08:00:00Z')
    const midnight = new Date('2026-12-23T16:00:00Z')
    const prev = new Date(+midnight - 1)
    const next = new Date(+midnight + 86400000)
    const base = {
      type: 'sign', scopeType: 'selected_accounts', status: 'success', createdAt: midnight,
      finishedAt: midnight, updatedAt: midnight, completedCount: 1, successCount: 1, totalCount: 1,
    }
    await db.batchTask.createMany({ data: [
      ...Array.from({ length: 61 }, (_, i) => ({ ...base, id: 'sample-' + String(i).padStart(2, '0'),
        finishedAt: i === 1 ? null : midnight, message: 'example-only' })),
      { ...base, id: 'prior', createdAt: prev, finishedAt: prev, status: 'failed', failedCount: 1, successCount: 0 },
      { ...base, id: 'later', createdAt: next, finishedAt: next },
      { ...base, id: 'ongoing', status: 'running', createdAt: prev, finishedAt: null, completedCount: 0, successCount: 0 },
    ] })
    const result = await taskOverview(db, now)
    assert.deepEqual(result.summary, { day: '2026-12-24', runningCount: 1, todayFinishedTasks: 61, todaySuccessfulItems: 61 })
    assert.equal(result.tasks[0].id, 'ongoing')
    assert.equal(result.tasks.length, 13)
    assert.doesNotMatch(JSON.stringify(result), /example-only/)
    const seen = new Set<string>()
    let before: string | undefined
    do {
      const { history, tasks } = await taskHistory({ before }, db)
      for (const task of tasks) {
        assert.ok(!seen.has(task.id))
        seen.add(task.id)
      }
      if (!before) {
        assert.deepEqual(history.counts, { all: 64, active: 1, done: 63, failed: 1 })
        await db.batchTask.create({ data: { ...base, id: 'new-row', createdAt: next } })
      }
      before = history.next
    } while (before)
    assert.equal(seen.size, 64)
    const exported = await taskExportPage({ status: 'failed' }, db)
    assert.equal(exported.tasks.length, 1)
    assert.equal(exported.tasks[0].id, 'prior')
    assert.doesNotMatch(JSON.stringify(exported), /example-only/)
    assert.ok(seen.has('ongoing') && !seen.has('new-row'))
    assert.equal((await taskHistory({ status: 'failed' }, db)).tasks[0].id, 'prior')
    assert.equal((await taskHistory({ q: 'sample-00' }, db)).tasks[0].id, 'sample-00')
    assert.equal((await taskHistory({ q: '%' }, db)).history.counts.all, 0)
    assert.equal((await taskHistory({ day: '2026-12-24' }, db)).history.counts.all, 61)
    assert.equal((await taskHistory({ finishedDay: '2026-12-24' }, db)).history.counts.all, 62)
    await db.account.create({ data: { id: 'account-a', phone: 'fixture-1234' } })
    await db.batchTaskItem.create({ data: { id: 'test-item', taskId: 'prior', accountId: 'account-a', orderIndex: 0 } })
    await db.taskSchedule.create({ data: { id: 'schedule-a', action: 'sign', name: '测试定时计划', timesJson: '[]', scopeType: 'admin_all' } })
    await db.batchTask.update({ where: { id: 'prior' }, data: { scheduleId: 'schedule-a' } })
    for (const selector of [{ suffix: '1234' }, { accountId: 'account-a' }, { scheduleId: 'schedule-a' }, { q: '定时' }]) {
      const page = await taskHistory(selector, db)
      assert.equal(page.history.counts.all, 1)
      assert.equal(page.tasks[0].id, 'prior')
    }
    await db.batchTask.createMany({ data: Array.from({ length: 251 }, (_, i) => ({
      ...base, message: 'example-only', id: 'export-row-' + i,
    })) })
    const first = await taskExportPage({ q: 'export-row' }, db)
    assert.equal(first.tasks.length, 250)
    assert.ok(first.exportPage.next)
    const last = await taskExportPage({ q: 'export-row', before: first.exportPage.next }, db)
    assert.equal(last.tasks.length, 1)
    assert.equal(last.exportPage.next, undefined)
    assert.equal(new Set([...first.tasks, ...last.tasks].map(t => t.id)).size, 251)
    assert.doesNotMatch(JSON.stringify(first), /example-only/)
  } finally {
    await db.$disconnect()
    if (started) execFileSync(bin('pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop'])
    rmSync(tmp, { recursive: true, force: true })
  }
})
