import { requestApiData } from './api'
import { TASK_TYPE_LABELS } from './accountHealth'
import type { V2BatchTask } from './types'

export type TaskOverview = {
  day: string
  runningCount: number
  todayFinishedTasks: number
  todaySuccessfulItems: number
}

export function loadTaskOverview(signal?: AbortSignal) {
  return requestApiData<{ tasks: V2BatchTask[]; summary: TaskOverview | undefined }>(
    '/api/tasks/list?view=overview', { signal },
  )
}

export type TaskFilter = 'all' | 'active' | 'done' | 'failed'
export type HistoryQuery = {
  status: TaskFilter
  q?: string
  before?: string
  day?: string
  finishedDay?: string
  accountId?: string
  scheduleId?: string
  suffix?: string
}
export type HistoryResult = {
  tasks: V2BatchTask[]
  history?: {
    counts: Record<TaskFilter, number>
    completed: number
    success: number
    next?: string
  }
}

export function historyRequest(query: HistoryQuery) {
  const params = new URLSearchParams({ view: 'history' })
  for (const [key, value] of Object.entries(query)) if (value) params.set(key, value)
  if (query.q) {
    const terms = query.q.toLowerCase()
    const types = Object.entries(TASK_TYPE_LABELS).filter(([, label]) => label.toLowerCase().includes(terms))
    if (types.length) params.set('types', types.map(([type]) => type).join(','))
  }
  return '/api/tasks/list?' + params
}

export function loadTaskHistory(path: string, signal?: AbortSignal) {
  return requestApiData<HistoryResult>(path, { signal })
}
