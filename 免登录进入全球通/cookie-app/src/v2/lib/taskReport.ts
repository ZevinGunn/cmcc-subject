import { requestApiData } from './api'
import { getTaskItemStatusDisplay, getTaskStatusDisplay, getTaskTypeLabel } from './accountHealth'
import { historyRequest, type HistoryQuery } from './taskHistory'
import type { V2BatchTask } from './types'

export function taskTime(value?: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return '—'
  return new Date(Date.parse(value) + 8 * 3600000).toISOString().slice(0, 23).replace('T', ' ')
}

export function taskElapsed(start?: string, end?: string) {
  if (!start || !end) return '—'
  const ms = Date.parse(end) - Date.parse(start)
  return Number.isFinite(ms) && ms >= 0 ? ms + ' ms' : '—'
}

export function maskedAccount(value?: string) {
  const match = value?.trim().match(/^(1[3-9]\d)(?:\d{4}|\*{4})(\d{4})$/)
  return match ? match[1] + '****' + match[2] : ''
}

// 只导出固定枚举、计数、时间和行号。逐号明细只列尾号，不保存任何响应、用户文字或内部标识。
const summaryHeaders = ['任务', '执行状态', '创建时间（北京）', '开始时间（北京）', '结束时间（北京）', '耗时', '总计', '已完成', '成功', '失败', '跳过']
const itemHeaders = ['序号', '号码后四位', '任务', '执行状态', '开始时间（北京）', '结束时间（北京）', '耗时']
const count = (n: number) => Number.isSafeInteger(n) && n >= 0 ? n : 0
const csvLine = (row: (string | number)[]) => row.map(cell => '"' + String(cell).replace(/"/g, '""') + '"').join(',') + '\r\n'
const title = (task: V2BatchTask) => getTaskTypeLabel(task.type) || '其他任务'

export function taskReport(tasks: V2BatchTask[], header = true) {
  return (header ? '\uFEFF' + csvLine(summaryHeaders) : '') + tasks.map(t => csvLine([
    title(t), getTaskStatusDisplay(t).label, taskTime(t.createdAt), taskTime(t.startedAt),
    taskTime(t.finishedAt), taskElapsed(t.startedAt, t.finishedAt),
    ...[t.totalCount, t.completedCount, t.successCount, t.failedCount, t.skippedCount].map(count),
  ])).join('')
}

type ExportPage = { tasks: V2BatchTask[]; exportPage: { next?: string } }
type ExportOptions = { signal: AbortSignal; progress: (done: number) => void }
const file = (parts: BlobPart[]) => new Blob(parts, { type: 'text/csv;charset=utf-8' })
const yieldToBrowser = () => new Promise<void>(resolve => setTimeout(resolve, 0))

export async function exportFiltered(query: HistoryQuery, expected: number, { signal, progress }: ExportOptions) {
  const chunks: BlobPart[] = []
  let before: string | undefined
  let count = 0
  do {
    signal.throwIfAborted()
    const path = historyRequest({ ...query, before }) + '&export=1'
    const { tasks, exportPage }: ExportPage = await requestApiData<ExportPage>(path, { signal })
    signal.throwIfAborted()
    if (!exportPage || !tasks.length || count + tasks.length > expected) throw new Error('导出数据有变动')
    chunks.push(taskReport(tasks, count === 0))
    count += tasks.length
    progress(count)
    before = exportPage.next
    await yieldToBrowser()
  } while (before)
  signal.throwIfAborted()
  if (count !== expected) throw new Error('导出记录数已变化')
  return file(chunks)
}

export async function exportItems(task: V2BatchTask, { signal, progress }: ExportOptions) {
  const chunks: BlobPart[] = ['\uFEFF' + csvLine(itemHeaders)]
  for (let start = 0; start < task.items.length; start += 100) {
    signal.throwIfAborted()
    const items = task.items.slice(start, start + 100)
    chunks.push(items.map((item, i) => csvLine([
      start + i + 1, maskedAccount(item.accountLabel).slice(-4) || '—', title(task),
      getTaskItemStatusDisplay(item.status, item.message).label,
      taskTime(item.startedAt), taskTime(item.finishedAt), taskElapsed(item.startedAt, item.finishedAt),
    ])).join(''))
    progress(start + items.length)
    await yieldToBrowser()
  }
  signal.throwIfAborted()
  return file(chunks)
}

export function downloadReport(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.download = name + '.csv'
  a.href = url
  a.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
