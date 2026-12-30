import {
  Bell, HeartPulse, CalendarDays, CalendarClock, ClipboardList, Cloud, Gift, History,
  KeyRound, LayoutDashboard, Link2, Megaphone, MessageSquare, PackagePlus, PackageSearch, SearchCheck,
  Send, Settings, ShieldCheck, Smartphone, Sparkles, UsersRound, Workflow, type LucideIcon,
} from 'lucide-react'
import { ACTIVITY_ENTRIES, activityHref, legacyModuleHref } from './activityNavigation'

export type PanelEntry = {
  label: string
  href: string
  icon: LucideIcon
  keywords?: string
  parent?: string
}

export const ACCOUNT_CENTER = '/v2/modules/accounts'
export const ACTIVITIES = '/v2/benefits'
export const CHAT = '/v2/workspace/lingxi'
export const BUSINESS = '/v2/business'
export const MODULE = '/v2/modules/cmcc-1'
const accounts = { label: '账号中心', href: ACCOUNT_CENTER, icon: UsersRound, keywords: '工作台授权 HAR 批量导入 缓存 号码池 状态' }
const chat = { label: '灵犀对话', href: CHAT, icon: MessageSquare, keywords: '即时对话' }
const hub = { label: '活动中心', href: ACTIVITIES, icon: Gift, keywords: '活动概览 全部活动 自动化 移动工作台 活动工作台' }
const business = { label: '业务查询', href: BUSINESS, icon: SearchCheck, keywords: '已订业务 套餐 合约 宽带 商城' }
export const PANEL_GROUPS: { label: string; items: PanelEntry[] }[] = [
  { label: '工作空间', items: [
    { label: '工作概览', href: '/v2', icon: LayoutDashboard, keywords: '首页 聚合 多号码运行 批量执行' },
    accounts,
  ] },
  { label: '任务中心', items: [
    { label:'计划日历', href:'/v2/calendar', icon:CalendarDays, keywords:'日程 下次执行' },
    { label: '自动化计划', href: '/v2/automations', icon: CalendarClock, keywords: '定时 调度' },
    { label: '执行记录', href: '/v2/tasks', icon: ClipboardList, keywords: '任务执行记录 批量任务 执行队列' },
    { label: '通知中心', href: '/v2/notifications', icon: Bell, keywords: '消息推送 PushPlus 推送记录 异常提醒' },
  ] },
  { label: '活动与业务', items: [
    hub,
    { label: '灵犀口令', href: '/v2/workspace/commands', icon: Send, keywords: '口令任务 定时计划 推送记录' },
    chat,
    business,
  ] },
  { label: '平台管理', items: [
    { label: '专属链接', href: '/v2/links', icon: Link2 },
    { label: '用户与权限', href: '/v2/users', icon: UsersRound },
    { label: '公告管理', href: '/v2/announcements', icon: Megaphone },
    { label: '日志与审计', href: '/v2/audit', icon: ShieldCheck },
    { label: '服务健康', href:'/v2/health', icon:HeartPulse, keywords:'网络 服务巡检 隧道' },
    { label: '系统设置', href: '/v2/settings', icon: Settings },
  ] },
]
export const ACCOUNT_VIEWS: PanelEntry[] = [
  { ...accounts, label: '号码与授权', icon: KeyRound },
  { label: '业务账号', href: '/v2/accounts', icon: Smartphone, keywords: '账号与登录缓存 CK' },
]
export const CHAT_VIEWS: PanelEntry[] = [
  { ...chat, label: '即时对话' },
  { label: '定时发送', href: CHAT + '/tasks', icon: CalendarClock, keywords: '灵犀定时发送' },
  { label: '对话记录', href: '/v2/workspace/history', icon: History, keywords: '灵犀历史' },
  { label: '服务概览', href: '/v2/workspace', icon: LayoutDashboard, keywords: '移动工作台概览' },
]

export const ACTIVITY_TOOLS: PanelEntry[] = [
  { label: '活动计划与记录', href: '/v2/workspace/activities', icon: Workflow, keywords: '签到与活动专区 后台调度' },
  { label: '活动平台设置', href: activityHref('platforms'), icon: Settings, keywords: '活动平台管理' },
]
export const ACTIVITY_CATALOG: { label: string; items: PanelEntry[] }[] = [
  { label: '签到与活动', items: [
    { label: '灵犀福利官', href: '/v2/modules/lingxi-welfare', icon: Gift },
    ...ACTIVITY_ENTRIES.filter(e => e.group === '签到与活动').map(e => ({ ...e, href: activityHref(e.slug) })),
    { label: '幸运三日签', href: ACTIVITIES + '/lucky-three-day', icon: CalendarClock },
    { label: '移动云盘', href: '/v2/workspace/cloud-drive', icon: Cloud },
  ] },
  { label: '卡券与权益', items: ACTIVITY_ENTRIES.filter(e => e.group === '卡券与权益').map(e => ({ ...e, href: activityHref(e.slug) })) },
]
export const ACTIVITY_OVERVIEW = { ...hub, label: '活动概览', icon: LayoutDashboard }
export const ACTIVITY_MENU_GROUPS = [...ACTIVITY_CATALOG, { label: '运行管理', items: ACTIVITY_TOOLS }]
export const QUERY_VIEWS: PanelEntry[] = [
  { label: '账单与套餐信息', href: activityHref('information'), icon: SearchCheck, keywords: '余量' },
  { label: '全球通查询', href: ACTIVITIES + '/global-telecom', icon: Sparkles, keywords: '等级 成长值 星动日' },
  { label: '产品查询', href: '/v2/product-query', icon: PackageSearch, keywords: '商城 商品库' },
  { label: '业务订购', href: BUSINESS + '/order', icon: PackagePlus },
]
const children = (parent: string, entries: PanelEntry[]) => entries.map(entry => ({ ...entry, parent }))
export const PANEL_ENTRIES = [
  ...PANEL_GROUPS.flatMap(group => group.items),
  ...children(ACCOUNT_CENTER, ACCOUNT_VIEWS.slice(1)),
  ...children(CHAT, CHAT_VIEWS.slice(1)),
  ...children(ACTIVITIES, ACTIVITY_MENU_GROUPS.flatMap(group => group.items)),
  ...children(BUSINESS, QUERY_VIEWS),
]
const index = new Map(PANEL_ENTRIES.map(entry => [entry.href, entry]))
export function panelEntryForPath(pathname: string, search = ''): PanelEntry | undefined {
  const path = pathname.replace(/\/$/, '')
  if (path === ACCOUNT_CENTER) return index.get(ACCOUNT_CENTER)
  if (path === MODULE) return index.get(legacyModuleHref(search).split('?')[0])
  if (path === activityHref('overview')) return index.get(ACTIVITIES)
  return index.get(path) ?? (path.startsWith(ACTIVITIES + '/lucky-three-day/') ? index.get(ACTIVITIES + '/lucky-three-day') : undefined)
}
export function findPanelEntries(query: string, entries = PANEL_ENTRIES) {
  const normalize = (value: string) => value.toLowerCase().replace(/[\s·]/g, '')
  const needle = normalize(query)
  return entries.filter(entry => normalize(entry.label + ' ' + (entry.keywords || '')).includes(needle))
}
