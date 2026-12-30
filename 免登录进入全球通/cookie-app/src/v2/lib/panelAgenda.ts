import { requestApiData } from './api'
import { usePanelRead } from './usePanelRead'
import type { V2Schedule } from './types'

export const commands = '/v2/workspace/commands'
export const campaign = '/api/workspace/v1/lingxi/campaign'
export const recharge = '/api/workspace/activities-app/recharge/api/plans'
import type { Plan } from './panelDates'
import { bjDay } from './panelDates'
export { bjDay, datePlus, forDay, nextTime } from './panelDates'
type Command = {
  planId: string
  settings: {
    enabled: boolean
    name?: string
    accountIds: string[]
    runDate?: string
    weekdays: number[]
    startTime: string
  }
}
export type Notice = { id: string; title: string; state: string; updatedAt: string; deliveryMessage?: string }
export type NoticePage = { notifications: Notice[]; notificationsEnabled: boolean; nextCursor?: string }
type Run = {
  id: string
  kind: string
  title: string
  state: string
  scheduledAt: string
  accountCount: number
  completedCount: number
  successCount: number
  planId?: string
}
type Plugin = 'welfare' | 'checkin' | 'star-day'
const activities = {
  checkin: ['签到有礼', '/v2/activities/checkin?view=manage'],
  welfare: ['灵犀福利官', '/v2/modules/lingxi-welfare'],
  'star-day': ['星动日签到', '/v2/activities/star-day'],
}
export async function moduleJson<T>(path: string, signal: AbortSignal) {
  const response = await fetch(path, { signal, cache: 'no-store' })
  if (!response.ok) throw response
  return (await response.json()) as T
}
export function workspaceRead<T>(query: string, signal: AbortSignal) {
  return requestApiData<T>(campaign + '?' + query, {
    signal,
    cache: 'no-store',
    headers: { 'X-Workspace-Client': '1' },
  })
}
export const readNotices = (signal: AbortSignal) => workspaceRead<NoticePage>('view=notifications&limit=10', signal)
export const readToday = (signal: AbortSignal) =>
  workspaceRead<{ runs: Run[] }>('view=runs&limit=10&day=' + bjDay(), signal)
const readCommands = async (signal: AbortSignal) => {
  const data = await workspaceRead<{ plans?: Command[]; settings?: Command['settings'] }>('view=summary', signal)
  return (data.plans ?? (data.settings ? [{ planId: 'weekly', settings: data.settings }] : [])).map(
    ({ planId, settings: s }): Plan => ({
      key: 'cmd-' + planId,
      name: s.name || '灵犀口令',
      at: s.startTime,
      enabled: s.enabled,
      source: '灵犀口令',
      date: s.runDate,
      days: s.weekdays,
      scope: s.accountIds.length + ' 个号码',
      href: commands + '?planId=' + encodeURIComponent(planId),
      history: commands + '?tab=records&planId=' + encodeURIComponent(planId),
    }),
  )
}
const readPlugins = (signal: AbortSignal) =>
  moduleJson<{ plans: { source: Plugin; time: string; enabled: boolean }[]; missing: Plugin[] }>(
    '/api/modules/cmcc-1/api/panel-agenda',
    signal,
  )
type RechargePlan = {
  id: string
  name: string
  date?: string
  enabled: boolean
  start_time: string
  account_ids: string[]
}
const readRecharge = async (signal: AbortSignal) => {
  const data = await moduleJson<{ plans: RechargePlan[]; configured: boolean }>(recharge, signal)
  return data.plans.map(
    (s): Plan => ({
      key: 'recharge-' + s.id,
      name: s.name,
      at: s.start_time,
      enabled: s.enabled,
      source: '周三充值日',
      scope: s.account_ids.length + ' 个号码',
      days: [3],
      date: s.date,
      href: '/v2/activities/recharge',
      history: '/v2/activities/recharge?tab=tasks',
    }),
  )
}
export function useAgenda(schedules: V2Schedule[]) {
  const modules = usePanelRead(readPlugins),
    lingxi = usePanelRead(readCommands),
    wed = usePanelRead(readRecharge)
  const plans: Plan[] = [
    ...schedules.flatMap((s) =>
      s.times.map((at, i) => ({
        key: 'base-' + s.id + '-' + i,
        name: s.name,
        source: '通用计划',
        timezone: s.timezone,
        at,
        enabled: s.enabled,
        href: '/v2/automations?scheduleId=' + encodeURIComponent(s.id),
        history: '/v2/tasks?scheduleId=' + encodeURIComponent(s.id),
      })),
    ),
    ...(modules.data?.plans || []).map((s) => ({
      key: s.source,
      name: activities[s.source][0],
      source: '共享活动',
      at: s.time,
      enabled: s.enabled,
      href: activities[s.source][1],
    })),
    ...(lingxi.data || []),
    ...(wed.data || []),
  ]
  const errors = [
    modules.failed && '共享活动',
    wed.failed && '充值日',
    lingxi.failed && '口令',
    ...(modules.data?.missing ?? []).map((k) => activities[k][0]),
  ].filter(Boolean)
  return { plans, errors, loading: [modules, wed, lingxi].some((s) => !s.data && !s.failed) }
}
