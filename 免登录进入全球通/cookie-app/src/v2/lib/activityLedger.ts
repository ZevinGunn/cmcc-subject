import { useLocation } from 'react-router-dom'
import { ACTIVITY_ENTRIES, activityHref, moduleForPath, usesModule } from './activityNavigation'
import { usePanelRead } from './usePanelRead'
import { workspaceRequest } from './workspaceApi'

type ActivityItem = {
  id: string; slug: string; channel: 'activities' | 'modules'; title: string; taskKind?: string; phoneMasked?: string
}
export type ActivityPlan = ActivityItem & {
  enabled: boolean; conflict: boolean; time: string; summary?: string; date?: string; days?: number[]
}
export type ActivityRecord = ActivityItem & {
  at: string; state: 'done' | 'running' | 'failed' | 'skipped' | 'auth' | 'ineligible' | 'unknown' | 'pending'
  detail: string
}
export type Ledger = {
  plans: ActivityPlan[]; records: ActivityRecord[]; unavailable: string[]
  truncated: boolean; page: number; hasMore: boolean
}
export const ledgerPath = '/v2/workspace/activities'
const sharedActivities = [
  { slug: 'lingxi-welfare', label: '灵犀福利官', href: '/v2/modules/lingxi-welfare' },
  { slug: 'lingxi-tasks', label: '灵犀定时发送', href: '/v2/workspace/lingxi/tasks' },
]
export const ledgerActivities = [
  ...sharedActivities,
  ...ACTIVITY_ENTRIES.filter(e => !['platforms', 'information', 'member-benefits'].includes(e.slug)),
]
export const logActivities = [
  { slug: 'commands', label: '灵犀口令', href: '/v2/workspace/commands' },
  ...sharedActivities,
  ...ACTIVITY_ENTRIES.filter(e => e.slug !== 'platforms').map(e => ({ ...e, href: activityHref(e.slug) })),
  { slug: 'lucky-three-day', label: '幸运三日签', href: '/v2/benefits/lucky-three-day' },
  { slug: 'cloud-drive', label: '移动云盘', href: '/v2/workspace/cloud-drive' },
  { slug: 'global-telecom', label: '全球通查询', href: '/v2/benefits/global-telecom' },
]
export function logsHref(slug: string) {
  return ledgerPath + '?tab=logs&slug=' + encodeURIComponent(slug || 'checkin')
}

export type ActivityLog = Omit<ActivityRecord, 'channel'> & {
  channel: ActivityRecord['channel'] | 'workspace' | 'panel'
  batch?: string; code?: string; sequence?: number; durationMs?: number; submitted?: boolean
  sentAt?: string; receivedAt?: string
}
export function fetchLogs(signal: AbortSignal, slug: string, page: number, phone: string, day: string) {
  const params = new URLSearchParams({ slug, page: String(page) })
  if (phone) params.set('phone', phone)
  if (day) params.set('day', day)
  return workspaceRequest<Pick<Ledger, 'unavailable' | 'page' | 'hasMore'> & { records: ActivityLog[] }>(
    '/activity-logs?' + params, 'GET', undefined, signal)
}

export function ledgerHref(slug: string) {
  return ledgerPath + '?slug=' + encodeURIComponent(slug)
}

export function fetchLedger(signal: AbortSignal, slug = '', page = 1) {
  const query = new URLSearchParams()
  if (slug) query.set('slug', slug)
  if (page > 1) query.set('page', String(page))
  return workspaceRequest<Ledger>('/activity-ledger' + (query.size ? '?' + query : ''), 'GET', undefined, signal)
}

export function planHref(plan: ActivityPlan) {
  if (plan.slug === 'lingxi-tasks') return '/v2/workspace/lingxi/tasks?planRef=' + encodeURIComponent(plan.id)
  if (plan.slug === 'lingxi-welfare') return '/v2/modules/lingxi-welfare'
  if (!ledgerActivities.some(a => a.slug === plan.slug)) return ledgerPath
  const path = activityHref(plan.slug)
  const item = moduleForPath(path)
  const query = new URLSearchParams()
  if (item && usesModule(item[0]) !== (plan.channel === 'modules')) query.set('planRef', plan.id)
  if (plan.slug === 'checkin' && plan.channel === 'modules') query.set('view', 'manage')
  if (plan.slug === 'recharge') query.set('tab', plan.taskKind === '充值日打卡' ? 'checkin' : 'plans')
  return path + (query.size ? '?' + query : '')
}

// 兼容入口必须与当前管理员的实际计划、活动及执行服务一致。出口展示复用同一次读取。
export function useActivityTarget() {
  const { pathname, search } = useLocation()
  const path = pathname.replace(/\/$/, '')
  const query = new URLSearchParams(search)
  const item = moduleForPath(path)
  const slug = item?.[0] === 'lingxi-tasks' ? item[0] : path.split('/').pop() || ''
  const ref = item && (slug === 'lingxi-tasks' || path.startsWith('/v2/activities/')) && slug !== 'platforms' ? query.get('planRef') : null
  const { data, failed, retry } = usePanelRead(fetchLedger, { enabled: !!ref, dependsOnAccounts: true, pollMs: 0 })
  const plan = ref ? data?.plans.find(p => p.id === ref && p.slug === slug) : undefined
  const isModule = plan ? plan.channel === 'modules' : !!item && usesModule(item[0], query.get('section'))
  return { item, slug, ref, plan, isModule, loading: !!ref && !data && !failed, failed, retry }
}
