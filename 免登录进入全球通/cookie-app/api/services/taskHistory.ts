import type { Prisma, PrismaClient } from '@prisma/client'
import { getPrisma } from './prisma.js'

const active = ['pending', 'running']
const pageSize = 15
const orderBy = [{ createdAt: 'desc' }, { id: 'desc' }] satisfies Prisma.BatchTaskOrderByWithRelationInput[]
const select = {
  id: true, type: true, scopeType: true, status: true, source: true, scheduleId: true,
  totalCount: true, completedCount: true, successCount: true, failedCount: true, skippedCount: true,
  createdAt: true, updatedAt: true, startedAt: true, finishedAt: true, message: true,
} satisfies Prisma.BatchTaskSelect

// 列表只返回展示字段，取消状态需要的提示单独归一。详情仍按原接口校验。
function toRow({ message, ...task }: Prisma.BatchTaskGetPayload<{ select: typeof select }>) {
  return { ...task, items: [], message: /停止|取消|cancel/i.test(message || '') ? '已停止' : undefined }
}

export class InvalidTaskFilter extends Error {}

function dayBounds(day: string) {
  const gte = new Date(day + 'T00:00:00+08:00')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(+gte) || beijingDay(gte) !== day) {
    throw new InvalidTaskFilter('请选择有效的北京时间日期')
  }
  return { gte, lt: new Date(+gte + 86400000) }
}
const beijingDay = (at: Date) => new Date(+at + 8 * 3600000).toISOString().slice(0, 10)
function finishedOn(day: string): Prisma.BatchTaskWhereInput {
  const range = dayBounds(day)
  return { status: { notIn: active }, OR: [{ finishedAt: range }, { finishedAt: null, updatedAt: range }] }
}

export async function taskOverview(db: PrismaClient = getPrisma(), now = new Date()) {
  const day = beijingDay(now)
  const [running, recent, today] = await db.$transaction([
    db.batchTask.findMany({ where: { status: { in: active } }, select, orderBy }),
    db.batchTask.findMany({ where: { status: { notIn: active } }, select, orderBy, take: 12 }),
    db.batchTask.aggregate({ where: finishedOn(day), _count: true, _sum: { successCount: true } }),
  ], { isolationLevel: 'RepeatableRead' })
  return {
    tasks: [...running, ...recent].map(toRow),
    summary: { day, runningCount: running.length, todayFinishedTasks: today._count, todaySuccessfulItems: today._sum.successCount ?? 0 },
  }
}

const states: Record<string, Prisma.BatchTaskWhereInput> = {
  all: {},
  active: { status: { in: active } },
  done: { status: { notIn: active } },
  failed: { OR: [{ status: 'failed' }, { failedCount: { gt: 0 } }] },
}

export function taskFilters(params: Record<string, unknown>) {
  function read(key: string, max = 100) {
    const value = params[key]
    if (value === undefined) return ''
    if (typeof value !== 'string' || value.length > max) throw new InvalidTaskFilter('筛选条件无效')
    return value.trim()
  }
  const status = read('status') || 'all'
  if (!Object.prototype.hasOwnProperty.call(states, status)) throw new InvalidTaskFilter('任务状态无效')
  const day = read('day'), finishedDay = read('finishedDay')
  const accountId = read('accountId'), suffix = read('suffix'), scheduleId = read('scheduleId')
  const keyword = read('q', 80), types = read('types', 360).split(',').filter(Boolean)
  if (suffix && !/^\d{4}$/.test(suffix)) throw new InvalidTaskFilter('请输入手机号后四位')
  if (types.some(t => !/^[a-z_]{1,50}$/.test(t))) throw new InvalidTaskFilter('任务类别无效')
  const filters: Prisma.BatchTaskWhereInput[] = []
  if (day) filters.push({ createdAt: dayBounds(day) })
  if (finishedDay) filters.push(finishedOn(finishedDay))
  if (scheduleId) filters.push({ scheduleId })
  if (accountId || suffix) filters.push({
    items: { some: {
      ...(accountId ? { accountId } : {}),
      ...(suffix ? { account: { phone: { endsWith: suffix } } } : {}),
    } },
  })
  if (keyword) {
    // Prisma 在 PostgreSQL 上通过 ILIKE 查找，用户输入按字面匹配。
    const match = { contains: keyword.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const }
    filters.push({ OR: [
      { id: match }, { type: match }, { scheduleId: match }, { schedule: { name: match } },
      ...(types.length ? [{ type: { in: types } }] : []),
    ] })
  }
  const before = read('before', 200)
  const pageFilters: Prisma.BatchTaskWhereInput[] = [...filters, states[status]]
  if (before) {
    const [iso, id, extra] = before.split('|')
    const at = new Date(iso)
    if (!id || extra !== undefined || !Number.isFinite(+at) || at.toISOString() !== iso) {
      throw new InvalidTaskFilter('分页位置无效')
    }
    pageFilters.push({ OR: [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: id } }] })
  }
  return { filters, status, pageFilters }
}

function pageOf(rows: Prisma.BatchTaskGetPayload<{ select: typeof select }>[], size: number) {
  const last = rows[size - 1]
  const next = rows.length > size ? last.createdAt.toISOString() + '|' + last.id : undefined
  return { tasks: rows.slice(0, size).map(toRow), next }
}

// 导出沿用管理员权限与相同筛选、排序。每次只读一段，不重复计算全量统计。
export async function taskExportPage(params: Record<string, unknown>, db: PrismaClient = getPrisma()) {
  const { pageFilters } = taskFilters(params)
  const size = 250
  const rows = await db.batchTask.findMany({ where: { AND: pageFilters }, select, orderBy, take: size + 1 })
  const { tasks, next } = pageOf(rows, size)
  return { tasks, exportPage: { next } }
}

export async function taskHistory(params: Record<string, unknown>, db: PrismaClient = getPrisma()) {
  const { filters, status, pageFilters } = taskFilters(params)
  const groups = db.batchTask.groupBy({
    by: ['status'], where: { AND: filters }, _count: true, _sum: { completedCount: true, successCount: true },
  })
  const [rows, grouped, failed] = await db.$transaction([
    db.batchTask.findMany({ where: { AND: pageFilters }, select, orderBy, take: pageSize + 1 }),
    groups,
    db.batchTask.aggregate({
      where: { AND: [...filters, states.failed] }, _count: true, _sum: { completedCount: true, successCount: true },
    }),
  ], { isolationLevel: 'RepeatableRead' })

  const counts = { all: 0, active: 0, done: 0, failed: failed._count }
  let completed = 0, success = 0
  for (const group of grouped) {
    const key = active.includes(group.status) ? 'active' : 'done'
    counts.all += group._count
    counts[key] += group._count
    if (status === 'all' || status === key) {
      completed += group._sum.completedCount ?? 0
      success += group._sum.successCount ?? 0
    }
  }
  if (status === 'failed') {
    completed = failed._sum.completedCount ?? 0
    success = failed._sum.successCount ?? 0
  }
  const { tasks, next } = pageOf(rows, pageSize)
  return { tasks, history: { counts, completed, success, next } }
}
