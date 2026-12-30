import { CalendarClock, Gift, Headphones, SearchCheck, Settings, Sparkles, Ticket, WalletCards, type LucideIcon } from 'lucide-react'

type ActivityEntry = { slug: string; label: string; path: string; group: string; icon: LucideIcon }
export const ACTIVITY_ENTRIES: ActivityEntry[] = [
  { slug: 'star-day', label: '星动日', path: '/star-day', group: '签到与活动', icon: Sparkles },
  { slug: 'net-age', label: '网龄专区', path: '/net-age', group: '签到与活动', icon: Gift },
  { slug: 'recharge', label: '周三充值日 · 话费券', path: '/recharge/', group: '签到与活动', icon: CalendarClock },
  { slug: 'checkin', label: '签到有礼', path: '/checkin', group: '签到与活动', icon: CalendarClock },
  { slug: 'wechat-checkin', label: '微信渠道签到', path: '/checkin/wechat', group: '签到与活动', icon: CalendarClock },
  { slug: 'seven-day', label: '7日打卡分百万', path: '/seven-day', group: '签到与活动', icon: CalendarClock },
  { slug: 'native-group', label: 'App 通话组队', path: '/native-group', group: '签到与活动', icon: Headphones },
  { slug: 'daily-gold', label: '天天转金喜', path: '/daily-gold', group: '签到与活动', icon: Gift },
  { slug: 'monthly-coupon', label: '每月话费券', path: '/monthly-coupon', group: '卡券与权益', icon: Ticket },
  { slug: 'coupons', label: '我的卡券', path: '/coupons', group: '卡券与权益', icon: WalletCards },
  { slug: 'mobile-rights', label: '权益领取 · AI 豆', path: '/mobile-rights', group: '卡券与权益', icon: Gift },
  { slug: 'member-benefits', label: '会员权益领取', path: '/member-benefits', group: '卡券与权益', icon: Gift },
  { slug: 'information', label: '账单与套餐信息', path: '/information', group: '接入与查询', icon: SearchCheck },
  { slug: 'platforms', label: '活动平台管理', path: '/platforms', group: '活动管理', icon: Settings },
]
export const activityHref = (slug: string) => `/v2/activities/${slug}`

export function activityPanelHref(path: string): string | undefined {
  if (!path.startsWith('/') || path.startsWith('//') || /[\\\r\n]/.test(path)) return undefined
  const url = new URL(path, 'https://activity.local')
  const pathname = url.pathname.replace(/\/$/, '') || '/'
  const entry = ACTIVITY_ENTRIES.find(candidate => (candidate.path.replace(/\/$/, '') || '/') === pathname)
  const canonical: Record<string, string> = {
    '/': '/v2/benefits', '/lingxi-welfare': '/v2/modules/lingxi-welfare',
    '/lingxi': '/v2/workspace/lingxi', '/lingxi/tasks': '/v2/workspace/lingxi/tasks',
    '/bills': activityHref('information'),
    '/login': '/v2/modules/accounts', '/accounts': '/v2/modules/accounts',
  }
  for (const key of ['panel', 'link', 'publicLinkId', 'view']) url.searchParams.delete(key)
  const href = entry ? activityHref(entry.slug) : canonical[pathname]
  return href ? href + url.search + url.hash : undefined
}

export const activityViews = [
  ['wechat-checkin', '微信渠道签到', 'checkin/wechat'],
  ['star-day', '星动日', 'star-day'],
  ['recharge', '周三充值日', 'recharge/'],
  ['lingxi-welfare', '灵犀福利官', 'lingxi-welfare'],
  ['checkin', '签到有礼', 'checkin'],
  ['seven-day', '7 日打卡分百万', 'seven-day'],
  ['lingxi', '灵犀对话', 'lingxi'],
  ['net-age', '网龄', 'net-age'],
  ['native-group', 'APP 通话组队', 'native-group'],
  ['coupons', '我的卡券', 'coupons'],
  ['bills', '信息查询', 'information'],
  ['member-benefits', '会员领取', 'member-benefits'],
] as const

// 同一活动下保留两类账号已有的计划和历史，旧链接只映射到已登记的功能。
export const moduleViews = [
  ...activityViews,
  ['lingxi-tasks', '定时发送', 'lingxi/tasks'],
  ['platforms', '活动平台设置', 'platforms'],
] as const

const modulePaths = new Map(moduleViews.map(item => [activityPanelHref('/' + item[2]), item]))
export function moduleForPath(path: string) {
  return modulePaths.get(path)
}

// 按能力确定唯一的操作页。只有已登记的旧计划可以回到原执行服务管理。
export function usesModule(id: string, section: string | null = null) {
  if (id === 'platforms') return section === 'packages'
  return !['recharge', 'coupons', 'lingxi', 'lingxi-tasks'].includes(id)
}

export function accountCenterHref(search: string) {
  const source = new URLSearchParams(search)
  const target = new URLSearchParams()
  for (const key of ['account', 'number']) {
    const value = source.get(key)
    if (value && /^[a-z0-9:_.-]{1,160}$/i.test(value)) target.set(key, value)
  }
  return '/v2/modules/accounts' + (target.size ? '?' + target : '')
}

export function sharedActivityHref(id: string, search = '', hash = '') {
  if (id === 'accounts') return accountCenterHref(search)
  const item = moduleViews.find(([key, , target]) => key === id || target === id)
  if (!item) return '/v2/benefits'
  const url = new URL(activityPanelHref('/' + item[2])!, 'https://activity.local')
  const query = new URLSearchParams(search)
  if (id === 'checkin') {
    if (query.get('view') === 'manage') url.searchParams.set('view', 'manage')
  } else if (id === 'platforms') {
    url.searchParams.set('section', 'packages')
  }
  if (item[0] === 'wechat-checkin' && (query.get('authorize') === '1' || hash === '#authorize')) {
    url.searchParams.set('authorize', '1')
  }
  const tab = query.get('tab')
  if (tab && /^[a-z0-9_-]{1,40}$/i.test(tab)) url.searchParams.set('tab', tab)
  if (/^#[a-z0-9_-]{1,64}$/i.test(hash)) url.hash = hash
  return url.pathname + url.search + url.hash
}

export function legacyModuleHref(search: string, hash = '') {
  return sharedActivityHref(new URLSearchParams(search).get('activity') || '', search, hash)
}
