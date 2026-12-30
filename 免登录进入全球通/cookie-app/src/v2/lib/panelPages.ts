import { lazy, type ComponentType, type SyntheticEvent } from 'react'

// 页面组件和预加载使用同一份入口。预加载只下载代码，不读取账号或业务数据。
const loaders = new Map<string, () => Promise<unknown>>()
function page<T extends ComponentType<never>>(path: string, load: () => Promise<{ default: T }>) {
  loaders.set(path, load)
  return lazy(load)
}

export const V2Dashboard = page('/v2', () => import('../pages/V2Dashboard'))
export const CheckinPage = page('/v2/activities/checkin', () => import('../pages/CheckinPage'))
export const V2BenefitsPage = page('/v2/benefits', () => import('../pages/V2BenefitsPage'))
export const ModulePage = page('/v2/modules', () => import('../pages/ModulePage'))
export const WorkspaceActivityPage = page('/v2/activities', () => import('../pages/workspace/WorkspaceActivityPage'))
export const WorkspacePage = page('/v2/workspace', () => import('../pages/workspace/WorkspacePage'))
export const PublicLinksAdmin = page('/v2/links', () => import('@/pages/PublicLinksAdmin'))
export const UsersAdmin = page('/v2/users', () => import('@/pages/UsersAdmin'))
export const V2AccountsPage = page('/v2/accounts', () => import('../pages/V2AccountsPage'))
export const V2AnnouncementsPage = page('/v2/announcements', () => import('../pages/V2AnnouncementsPage'))
export const V2AuditPage = page('/v2/audit', () => import('../pages/V2AuditPage'))
export const V2AutomationsPage = page('/v2/automations', () => import('../pages/V2AutomationsPage'))
export const V2LuckyThreeDayPage = page('/v2/benefits/lucky-three-day', () => import('../pages/V2LuckyThreeDayPage'))
export const V2GlobalTelecomPage = page('/v2/benefits/global-telecom', () => import('../pages/V2GlobalTelecomPage'))
export const V2BusinessPage = page('/v2/business', () => import('../pages/V2BusinessPage'))
export const V2RetailProductQueryPage = page('/v2/product-query', () => import('../pages/V2RetailProductQueryPage'))
export const V2UnifiedBusinessOrderPage = page('/v2/business/order', () => import('../pages/V2UnifiedBusinessOrderPage'))
export const ActivityRecords = page('/v2/tasks?source=activities', () => import('../pages/ActivityRecords'))
export const PanelHealth = page('/v2/health', () => import('../pages/PanelHealth'))
export const PlanCalendar = page('/v2/calendar', () => import('../pages/PlanCalendar'))
export const NotificationCenter = page('/v2/notifications', () => import('../pages/NotificationCenter'))
export const V2SettingsPage = page('/v2/settings', () => import('../pages/V2SettingsPage'))
export const V2TasksPage = page('/v2/tasks', () => import('../pages/V2TasksPage'))

export function preparePanelPage(event: SyntheticEvent) {
  if (!(event.target instanceof Element)) return
  const link = event.target.closest<HTMLElement>('a[href], [data-panel-href]')
  const href = link?.dataset.panelHref || link?.getAttribute('href') || ''
  if (!href.startsWith('/v2')) return
  const url = new URL(href, window.location.origin)
  const path = url.pathname.replace(/\/$/, '')
  const target = path === '/v2/tasks' && url.searchParams.get('source') === 'activities' ? '/v2/tasks?source=activities'
    : path.startsWith('/v2/workspace/') ? '/v2/workspace'
    : path.startsWith('/v2/modules/') || ['/v2/activities/native-group', '/v2/activities/wechat-checkin'].includes(path) ? '/v2/modules'
    : path.startsWith('/v2/activities/') && path !== '/v2/activities/checkin' ? '/v2/activities'
    : path.startsWith('/v2/benefits/lucky-three-day/') ? '/v2/benefits/lucky-three-day' : path
  void loaders.get(target)?.().catch(() => undefined)
}
