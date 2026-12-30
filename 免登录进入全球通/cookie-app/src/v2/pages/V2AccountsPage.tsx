import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Button, Dropdown, Pagination, Table, Tag } from 'antd'
import { globalSignStatus, useBeijingDay } from '../lib/accountActivity'
import { useSearchParams } from 'react-router-dom'
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  ChevronRight,
  ListChecks,
  Plus,
  Search,
  SearchCheck,
  ShieldCheck,
  Smartphone,
  Trash2,
  WifiOff,
  X,
  type LucideIcon,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import type { V2Account } from '../lib/types'

export type V2AccountTaskType = 'ck_maintenance' | 'refresh_and_sign' | 'query_info'

export type V2AccountsPageProps = {
  accounts: V2Account[]
  loading: boolean
  error?: string | null
  selectedIds: string[]
  onSelectionChange: (ids: string[]) => void
  onRefresh: () => void | Promise<void>
  onOpenAccount: (account: V2Account) => void
  onAddAccount: () => void
  onStartTask: (type: V2AccountTaskType, accountIds: string[]) => void | Promise<void>
  onDeleteSelected: (accountIds: string[]) => void
  deleting?: boolean
}

type HealthFilter = 'all' | 'healthy' | 'attention' | 'offline' | 'disabled'
type HealthState = Exclude<HealthFilter, 'all'> | 'disabled'

type AccountView = {
  account: V2Account
  id: string
  label: string
  phone: string
  health: HealthState
  healthLabel: string
  healthReason: string
  cookieLabel: string
  loginMethod: string
  expiryLabel: string
  linkCount: number
  ownerLabel: string
  activityLabels: string[]
  updatedLabel: string
  searchText: string
}

const PAGE_SIZE = 20
function mobileQuery() { return window.matchMedia('(max-width: 767px)') }
function subscribeToSize(update: () => void) {
  const query = mobileQuery()
  query.addEventListener('change', update)
  return () => query.removeEventListener('change', update)
}

const FILTERS: Array<{ value: HealthFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'healthy', label: '健康' },
  { value: 'attention', label: '需处理' },
  { value: 'offline', label: '未登录' },
  { value: 'disabled', label: '已停用' },
]

const TASKS: Array<{
  type: V2AccountTaskType
  label: string
  icon: LucideIcon
}> = [
  { type: 'ck_maintenance', label: 'CK 维护', icon: ShieldCheck },
  { type: 'refresh_and_sign', label: '刷新并签到', icon: ListChecks },
  { type: 'query_info', label: '查询信息', icon: SearchCheck },
]

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function accountRecord(account: V2Account): Record<string, unknown> {
  return account as unknown as Record<string, unknown>
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function firstString(record: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = stringValue(record[key])
    if (value) return value
  }
  return ''
}

function firstBoolean(record: Record<string, unknown>, keys: string[]): boolean | undefined {
  for (const key of keys) {
    if (typeof record[key] === 'boolean') return record[key]
  }
  return undefined
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map(stringValue).filter(Boolean)
}

function maskPhone(value: string): string {
  const normalized = value.replace(/\s+/g, '')
  const digits = normalized.replace(/\D+/g, '')
  if (/^1\d{10}$/.test(digits)) {
    return `${digits.slice(0, 3)}****${digits.slice(-4)}`
  }
  return normalized || '未获取号码'
}

function redactSensitiveText(value: string): string {
  return value
    .replace(/1\d{10}/g, (phone) => maskPhone(phone))
    .replace(/\b(cookie|token|authorization)\s*[:=]\s*[^\s,，]+/gi, '$1=[已隐藏]')
    .replace(/\b[A-Za-z0-9_+/=-]{64,}\b/g, '[已隐藏]')
}

function formatDateTime(value: string): string {
  if (!value) return '未记录'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date)
}

function formatExpiry(value: string): { label: string; attention: boolean; expired: boolean } {
  if (!value) return { label: '未记录到期时间', attention: false, expired: false }
  const expiry = new Date(value).getTime()
  if (!Number.isFinite(expiry)) return { label: value, attention: false, expired: false }
  const remaining = expiry - Date.now()
  if (remaining <= 0) return { label: '登录态已到期', attention: true, expired: true }
  const hours = Math.floor(remaining / (60 * 60 * 1000))
  if (hours < 12) return { label: `${Math.max(1, hours)} 小时内到期`, attention: true, expired: false }
  if (hours < 48) return { label: `${hours} 小时后到期`, attention: false, expired: false }
  return { label: `${Math.floor(hours / 24)} 天后到期`, attention: false, expired: false }
}

function mapLoginMethod(value: string): string {
  const normalized = value.toLowerCase()
  if (normalized.includes('qr')) return 'App 扫码'
  if (normalized.includes('yunpan')) return '云盘登录'
  if (normalized.includes('manual') || normalized.includes('cookie')) return '手动 CK'
  if (normalized.includes('sms')) return '短信登录'
  return value || '未记录'
}

function explicitHealth(record: Record<string, unknown>): {
  status: string
  label: string
  tone: string
} {
  const health = asRecord(record.health)
  return {
    status: firstString(health ?? {}, ['status']) || firstString(record, ['healthStatus']),
    label: firstString(health ?? {}, ['label']),
    tone: firstString(health ?? {}, ['tone']),
  }
}

function healthStateFromExplicit(status: string, tone: string): HealthState | undefined {
  const value = `${status} ${tone}`.toLowerCase()
  if (!value.trim()) return undefined
  if (/disabled|stopped|ban|停用|禁用/.test(value)) return 'disabled'
  if (/invalid|expired|error|danger|red|未登录|失效|离线/.test(value)) return 'offline'
  if (/expiring|maintenance|unknown|attention|warning|warn|amber|yellow|risk|待处理|注意|风险/.test(value)) {
    return 'attention'
  }
  if (/healthy|success|good|ok|green|健康|正常/.test(value)) return 'healthy'
  if (/offline/.test(value)) return 'offline'
  return undefined
}

function accountId(account: V2Account): string {
  return firstString(accountRecord(account), ['id', 'accountId'])
}

function buildAccountView(account: V2Account): AccountView {
  const record = accountRecord(account)
  const rawRecord = asRecord(record.raw) ?? {}
  const id = accountId(account)
  const label = redactSensitiveText(firstString(record, ['label', 'name', 'displayName'])) || '未命名账号'
  const rawPhone = firstString(record, ['displayPhone', 'phoneMasked', 'phone'])
  const phone = maskPhone(rawPhone)
  const hasCookie = firstBoolean(record, ['hasCookie']) === true
  const hasYunpanSession = firstBoolean(record, ['hasYunpanSession']) === true
  const hasCmccAppCookie = firstBoolean(record, ['hasCmccAppCookie']) === true
  const invalidAt = firstString(rawRecord, ['cookieInvalidAt'])
  const disabledAt = firstString(rawRecord, ['disabledAt'])
  const expiry = formatExpiry(firstString(record, ['cookieExpireAt', 'smsLoginExpireAt']))
  const declaredHealth = explicitHealth(record)
  const declaredState = healthStateFromExplicit(declaredHealth.status, declaredHealth.tone)

  let health: HealthState
  if (disabledAt || declaredState === 'disabled') health = 'disabled'
  else if (declaredState) health = declaredState
  else if (invalidAt || expiry.expired) health = 'offline'
  else if (expiry.attention) health = 'attention'
  else if (hasCookie) health = 'healthy'
  else health = 'offline'

  const healthLabel =
    declaredHealth.label ||
    (health === 'healthy'
      ? '健康'
      : health === 'attention'
        ? '需处理'
        : health === 'disabled'
          ? '已停用'
          : '未登录')

  const healthReason = redactSensitiveText(account.health?.reason || '') || (
    health === 'disabled'
      ? '账号已停用'
      : declaredHealth.status === 'invalid' || invalidAt
        ? 'CK 已失效'
        : declaredHealth.status === 'expired' || expiry.expired
          ? '登录态已到期'
          : declaredHealth.status === 'expiring' || expiry.attention
            ? expiry.label
            : declaredHealth.status === 'maintenance'
              ? '扩展登录态需要维护'
              : declaredHealth.status === 'unknown'
                ? '等待状态检测'
            : !hasCookie && hasYunpanSession
              ? '云盘会话可置换全球通 Token'
              : health === 'offline'
                ? '缺少可用 CK'
                : '登录态可用')

  const cookieLabel = hasCookie
    ? hasCmccAppCookie
      ? '10086 / CMCC 可用'
      : '10086 CK 可用'
    : hasYunpanSession
      ? '云盘已登录 / 无 10086 CK'
      : '无可用 CK'

  const publicLinkIds = stringArray(record.publicLinkIds)
  const singleLinkId = firstString(record, ['publicLinkId'])
  const linkCount = publicLinkIds.length || (singleLinkId ? 1 : 0)
  const ownerLabel =
    firstString(rawRecord, ['ownerDisplayName', 'ownerUsername']) ||
    (firstString(rawRecord, ['userId']) ? '已绑定用户' : '未绑定用户')
  const loginMethod = mapLoginMethod(firstString(rawRecord, ['lastLoginMethod', 'cookieSource']))

  const activityLabels = [globalSignStatus(account.raw).label,
    account.raw?.xdrReceiveUpdatedAt ? '星动日同步 ' + formatDateTime(account.raw.xdrReceiveUpdatedAt) : '星动日待查询']

  const updatedAt = firstString(record, ['updatedAt', 'cookieUpdatedAt'])
  const searchableValues = [
    id,
    label,
    rawPhone,
    phone,
    ownerLabel,
    ...publicLinkIds,
    singleLinkId,
    healthLabel,
  ]

  return {
    account,
    id,
    label,
    phone,
    health,
    healthLabel,
    healthReason,
    cookieLabel,
    loginMethod,
    expiryLabel: expiry.label,
    linkCount,
    ownerLabel,
    activityLabels,
    updatedLabel: formatDateTime(updatedAt),
    searchText: searchableValues.join(' ').toLowerCase(),
  }
}

function healthVisual(health: HealthState): {
  icon: LucideIcon
  badge: string
  dot: string
} {
  if (health === 'healthy') {
    return {
      icon: CheckCircle2,
      badge: 'border-emerald-200 bg-emerald-50 text-emerald-700',
      dot: 'bg-emerald-500',
    }
  }
  if (health === 'attention') {
    return {
      icon: AlertTriangle,
      badge: 'border-amber-200 bg-amber-50 text-amber-800',
      dot: 'bg-amber-500',
    }
  }
  if (health === 'disabled') {
    return {
      icon: Ban,
      badge: 'border-zinc-200 bg-zinc-100 text-zinc-600',
      dot: 'bg-zinc-400',
    }
  }
  return {
    icon: WifiOff,
    badge: 'border-rose-200 bg-rose-50 text-rose-700',
    dot: 'bg-rose-500',
  }
}

function HealthBadge({ view }: { view: AccountView }) {
  const visual = healthVisual(view.health)
  const Icon = visual.icon
  return (
    <span
      className={cn(
        'inline-flex h-6 items-center gap-1 rounded-full border px-2 text-[11px] font-semibold',
        visual.badge,
      )}>
      <Icon className="h-3.5 w-3.5" />
      {view.healthLabel}
    </span>
  )
}

export default function V2AccountsPage({
  accounts,
  loading,
  error,
  selectedIds,
  onSelectionChange,
  onRefresh,
  onOpenAccount,
  onAddAccount,
  onStartTask,
  onDeleteSelected,
  deleting = false,
}: V2AccountsPageProps) {
  const [searchParams] = useSearchParams()
  const mobile = useSyncExternalStore(subscribeToSize, () => mobileQuery().matches, () => false)
  const listRef = useRef<HTMLElement>(null)
  const [page, setPage] = useState(1)
  const today = useBeijingDay()
  const [keyword, setKeyword] = useState('')
  const [healthFilter, setHealthFilter] = useState<HealthFilter>(() => {
    const requested = searchParams.get('status')
    return requested === 'attention' || requested === 'healthy' || requested === 'offline' || requested === 'disabled'
      ? requested
      : 'all'
  })

  useEffect(() => {
    const requested = searchParams.get('status')
    setHealthFilter(requested === 'attention' || requested === 'healthy' || requested === 'offline' || requested === 'disabled' ? requested : 'all')
  }, [searchParams])

  const views = useMemo(() => accounts.map(buildAccountView).filter((view) => view.id), [accounts, today])
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const normalizedKeyword = keyword.trim().toLowerCase()

  const counts = useMemo(() => {
    const next = { all: views.length, healthy: 0, attention: 0, offline: 0, disabled: 0 }
    for (const view of views) {
      if (view.health === 'healthy') next.healthy += 1
      else if (view.health === 'attention') next.attention += 1
      else if (view.health === 'disabled') next.disabled += 1
      else next.offline += 1
    }
    next.attention += next.offline
    return next
  }, [views])

  const filteredViews = useMemo(
    () =>
      views.filter((view) => {
        const matchesHealth =
          healthFilter === 'all' ||
          view.health === healthFilter || (healthFilter === 'attention' && view.health === 'offline')
        const matchesKeyword = !normalizedKeyword || view.searchText.includes(normalizedKeyword)
        return matchesHealth && matchesKeyword
      }),
    [healthFilter, normalizedKeyword, views],
  )

  useEffect(() => { setPage(1) }, [normalizedKeyword, healthFilter])
  const current = Math.min(page, Math.max(1, Math.ceil(filteredViews.length / PAGE_SIZE)))
  const pageRows = filteredViews.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE)
  function goToPage(next: number) {
    setPage(next)
    listRef.current?.scrollIntoView({ block: 'start' })
  }
  const visibleIds = useMemo(() => filteredViews.map((view) => view.id), [filteredViews])
  const visibleSelectedCount = visibleIds.filter((id) => selectedSet.has(id)).length
  const hiddenSelectedCount = Math.max(0, selectedIds.length - visibleSelectedCount)
  const allPageSelected = pageRows.length > 0 && pageRows.every(view => selectedSet.has(view.id))
  const hasFilters = Boolean(normalizedKeyword || healthFilter !== 'all')

  function toggleAccount(id: string) {
    if (selectedSet.has(id)) onSelectionChange(selectedIds.filter((item) => item !== id))
    else onSelectionChange([...selectedIds, id])
  }

  function togglePage() {
    const ids = new Set(pageRows.map(view => view.id))
    onSelectionChange(allPageSelected
      ? selectedIds.filter(id => !ids.has(id))
      : [...new Set([...selectedIds, ...ids])])
  }

  function retainVisibleSelection() {
    onSelectionChange(visibleIds.filter((id) => selectedSet.has(id)))
  }

  const unavailable = !accounts.length && (loading || !!error)
  const emptyState = unavailable ? (
    <div className={loading ? 'sr-only' : 'p-4 text-center text-sm text-zinc-500'} role="status">
      {loading ? '正在读取账号…' : '账号数据暂不可用'}
    </div>
  ) : (
    <div className="flex min-h-56 flex-col items-center justify-center px-4 py-10 text-center">
      <Smartphone className="h-8 w-8 text-zinc-300" />
      <div className="mt-3 text-sm font-medium text-zinc-700">
        {accounts.length === 0 ? '暂无账号' : '没有匹配的账号'}
      </div>
      <div className="mt-1 text-xs text-zinc-500">
        {accounts.length === 0 ? '添加账号后会显示在这里。' : '调整搜索或健康状态筛选。'}
      </div>
      {hasFilters ? (
        <button
          type="button"
          onClick={() => {
            setKeyword('')
            setHealthFilter('all')
          }}
          className="mt-4 h-8 rounded-md bg-zinc-100 px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-200">
          清除筛选
        </button>
      ) : (
        <button
          type="button"
          onClick={onAddAccount}
          className="mt-4 inline-flex h-8 items-center gap-1.5 rounded-md bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-700">
          <Plus className="h-3.5 w-3.5" />
          添加账号
        </button>
      )}
    </div>
  )

  return (
    <div className="mx-auto w-full max-w-[1500px] space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900">业务账号管理</h2>
          <div className="mt-1 text-xs text-zinc-500">
            共 {unavailable ? '—' : counts.all} 个，{unavailable ? '—' : counts.attention} 个待处理
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onAddAccount}
            className="inline-flex h-9 items-center justify-center gap-2 rounded-md bg-blue-600 px-3 text-sm font-medium text-white hover:bg-blue-700">
            <Plus className="h-4 w-4" />
            添加账号
          </button>
        </div>
      </div>

      <section className="overflow-hidden rounded-md border border-zinc-200 bg-white">
        <div className="grid grid-cols-5 gap-px bg-zinc-200">
          {FILTERS.map((filter) => {
            const active = healthFilter === filter.value
            const count = counts[filter.value]
            const visual =
              filter.value === 'healthy'
                ? 'bg-emerald-500'
                : filter.value === 'attention'
                  ? 'bg-amber-500'
                  : filter.value === 'offline'
                    ? 'bg-rose-500'
                    : filter.value === 'disabled'
                      ? 'bg-zinc-500'
                    : 'bg-zinc-400'
            return (
              <button
                key={filter.value}
                type="button"
                aria-pressed={active}
                onClick={() => setHealthFilter(filter.value)}
                className={cn(
                  'flex min-h-16 items-center justify-center gap-1 bg-white px-0.5 text-center transition-colors sm:justify-between sm:px-4 sm:text-left',
                  active ? 'bg-blue-50 ring-1 ring-inset ring-blue-300' : 'hover:bg-zinc-50/70',
                )}>
                <div>
                  <div className="text-xs font-medium text-zinc-500">{filter.label}</div>
                  <div className="mt-1 text-lg font-semibold text-zinc-950">{unavailable ? '—' : count}</div>
                </div>
                <span className={cn('hidden h-2.5 w-2.5 rounded-full sm:block', visual)} />
              </button>
            )
          })}
        </div>
      </section>

      <section ref={listRef} aria-busy={loading} className="scroll-mt-20 rounded-md border border-zinc-200 bg-white">
        <div className="flex flex-col gap-3 border-b border-zinc-200 p-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row sm:items-center">
            <label className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-md border border-zinc-200 bg-white px-3 focus-within:border-emerald-500 focus-within:ring-2 focus-within:ring-emerald-100 sm:max-w-md">
              <Search className="h-4 w-4 shrink-0 text-zinc-400" />
              <input
                value={keyword}
                onChange={(event) => setKeyword(event.target.value)}
                placeholder="搜索账号、备注、用户或专属链接"
                className="min-w-0 flex-1 bg-transparent text-sm text-zinc-800 outline-none placeholder:text-zinc-400"
              />
              {keyword ? (
                <button
                  type="button"
                  onClick={() => setKeyword('')}
                  aria-label="清空搜索"
                  className="grid h-6 w-6 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700">
                  <X className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </label>
            <div className="text-xs text-zinc-500">
              当前 {unavailable ? '—' : filteredViews.length} 个，已选 {selectedIds.length} 个
            </div>
          </div>

          {!mobile && <div className="flex max-w-full flex-wrap items-center gap-1.5">
            {TASKS.map((task) => {
              const Icon = task.icon
              return (
                <button
                  key={task.type}
                  type="button"
                  disabled={unavailable || selectedIds.length === 0}
                  onClick={() => void onStartTask(task.type, selectedIds)}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-zinc-100 px-2.5 text-xs font-medium text-zinc-700 hover:bg-zinc-200 disabled:cursor-not-allowed disabled:text-zinc-400">
                  <Icon className="h-3.5 w-3.5" />
                  {task.label}
                </button>
              )
            })}
            <button
              type="button"
              disabled={unavailable || selectedIds.length === 0 || deleting}
              onClick={() => onDeleteSelected(selectedIds)}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-rose-50 px-2.5 text-xs font-medium text-rose-700 hover:bg-rose-100 disabled:cursor-not-allowed disabled:bg-zinc-100 disabled:text-zinc-400">
              <Trash2 className="h-3.5 w-3.5" />
              {deleting ? '删除中' : '批量删除'}
            </button>
          </div>}
        </div>

        {!unavailable && hiddenSelectedCount > 0 ? (
          <div className="flex flex-col gap-2 border-b border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 sm:flex-row sm:items-center">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
              <span>
                已选 {selectedIds.length} 个账号，其中 {hiddenSelectedCount} 个不在当前筛选结果中。
              </span>
            </div>
            <div className="flex items-center gap-2 pl-6 sm:pl-0">
              <button
                type="button"
                onClick={retainVisibleSelection}
                className="font-medium text-amber-900 underline underline-offset-2">
                仅保留当前结果
              </button>
              <button
                type="button"
                onClick={() => onSelectionChange([])}
                className="font-medium text-amber-900 underline underline-offset-2">
                清空选择
              </button>
            </div>
          </div>
        ) : null}

        {error ? (
          <div className="m-3 flex items-start gap-3 rounded-md border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 flex-1">{redactSensitiveText(error)}</div>
            <button
              type="button"
              onClick={() => void onRefresh()}
              className="shrink-0 font-medium underline underline-offset-2">
              重试
            </button>
          </div>
        ) : null}

        {!mobile ? <div>
          <Table<AccountView> locale={{ emptyText: emptyState }} size="small" rowKey="id" dataSource={filteredViews} scroll={{ x: 1080 }} pagination={{ pageSize: PAGE_SIZE, hideOnSinglePage: true, showSizeChanger: false, current, onChange: goToPage }}
            rowSelection={{ selectedRowKeys: selectedIds, preserveSelectedRowKeys: true, onChange: keys => onSelectionChange(keys.map(String)) }}
            onRow={view => ({ onClick: () => onOpenAccount(view.account), className: 'cursor-pointer' })}
            columns={[
              { title: '账号', key: 'account', width: 185, render: (_, view) => <div><strong>{view.label}</strong><div className="panel-muted">{view.phone}</div></div> },
              { title: '健康状态', key: 'health', width: 175, render: (_, view) => <div><HealthBadge view={view} /><div className="panel-muted">{view.healthReason}</div></div> },
              { title: '登录态', key: 'login', width: 185, render: (_, view) => <div>{view.cookieLabel}<div className="panel-muted">{view.loginMethod} · {view.expiryLabel}</div></div> },
              { title: '归属', key: 'owner', width: 130, render: (_, view) => <div>{view.ownerLabel}<div className="panel-muted">{view.linkCount ? `${view.linkCount} 个专属链接` : '未关联链接'}</div></div> },
              { title: '活动结果', key: 'today', render: (_, view) => <div className="flex flex-wrap gap-1">{view.activityLabels.map(label => <Tag key={label}>{label}</Tag>)}</div> },
              { title: '更新', dataIndex: 'updatedLabel', width: 120 },
              { title: '操作', key: 'action', fixed: 'right', width: 60, render: (_, view) => <Button type="text" icon={<ChevronRight size={16} />} aria-label={`打开 ${view.label}`} onClick={event => { event.stopPropagation(); onOpenAccount(view.account) }} /> },
            ]} />
        </div> : <div className="divide-y divide-zinc-100">
          <div className="flex items-center justify-between gap-3 bg-zinc-50 px-3 py-2 text-xs text-zinc-600">
            <label className="inline-flex items-center gap-2 font-medium">
              <input
                type="checkbox"
                checked={allPageSelected}
                disabled={!pageRows.length}
                onChange={togglePage}
                className="h-4 w-4 rounded border-zinc-300 text-emerald-700 focus:ring-emerald-500"
              />
              {allPageSelected ? '取消本页' : '选择本页'} {unavailable ? '—' : pageRows.length}
            </label>
            {filteredViews.length > PAGE_SIZE && <button type="button" className="min-h-9 font-medium text-blue-700"
              onClick={() => onSelectionChange([...new Set([...selectedIds, ...visibleIds])])}>
              选择全部 {filteredViews.length} 个
            </button>}
          </div>
          {!pageRows.length && emptyState}
          {pageRows.map((view) => {
            const visual = healthVisual(view.health)
            return (
              <div
                key={view.id}
                className={cn('relative px-3 py-3', selectedSet.has(view.id) && 'bg-emerald-50/50')}>
                <div className="flex items-start gap-3">
                  <input
                    type="checkbox"
                    checked={selectedSet.has(view.id)}
                    onChange={() => toggleAccount(view.id)}
                    aria-label={`选择 ${view.label}`}
                    className="mt-1 h-4 w-4 shrink-0 rounded border-zinc-300 text-emerald-700 focus:ring-emerald-500"
                  />
                  <button
                    type="button"
                    onClick={() => onOpenAccount(view.account)}
                    className="min-w-0 flex-1 text-left">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="truncate text-sm font-semibold text-zinc-900">{view.label}</div>
                        <div className="mt-1 text-xs text-zinc-500">{view.phone}</div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <span className={cn('hidden h-2.5 w-2.5 rounded-full sm:block', visual.dot)} />
                        <ChevronRight className="h-4 w-4 text-zinc-400" />
                      </div>
                    </div>
                    <div className="mt-2 grid grid-cols-2 gap-2 text-xs">
                      <div className="rounded-md bg-zinc-50 px-2 py-1.5">
                        <div className="text-[10px] text-zinc-400">健康状态</div>
                        <div className="mt-0.5 truncate font-medium text-zinc-700">{view.healthLabel}</div>
                      </div>
                      <div className="rounded-md bg-zinc-50 px-2 py-1.5">
                        <div className="text-[10px] text-zinc-400">登录态</div>
                        <div className="mt-0.5 truncate font-medium text-zinc-700">{view.cookieLabel}</div>
                      </div>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-x-3 text-xs text-zinc-700">
                      {view.activityLabels.map(label => <span key={label}>{label}</span>)}
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-500">
                      <span>{view.loginMethod}</span>
                      <span>{view.expiryLabel}</span>
                      <span>{view.linkCount ? `${view.linkCount} 个链接` : '未关联链接'}</span>
                      <span>更新 {view.updatedLabel}</span>
                    </div>
                  </button>
                </div>
              </div>
            )
          })}
          {filteredViews.length > PAGE_SIZE && <div className="flex justify-center p-3">
            <Pagination current={current} onChange={goToPage} simple={{ readOnly: true }}
              showSizeChanger={false} pageSize={PAGE_SIZE} total={filteredViews.length} />
          </div>}
        </div>}
      </section>
      {mobile && !unavailable && selectedIds.length > 0 && <aside aria-label="已选业务账号操作"
        className="sticky bottom-0 z-20 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-200 bg-white p-2 shadow-md"
        style={{ paddingBottom: 'max(8px,env(safe-area-inset-bottom))' }}>
        {hiddenSelectedCount > 0 && <p className="w-full text-xs text-amber-800">包含 {hiddenSelectedCount} 个筛选外账号</p>}
        <Button type="text" aria-label="清空选择" onClick={() => onSelectionChange([])}>
          已选 {selectedIds.length}<X size={14}/>
        </Button>
        <Button type="primary" onClick={() => void onStartTask('query_info', selectedIds)}>查询信息</Button>
        <Dropdown trigger={['click']} placement="topRight" menu={{items: [
          ...TASKS.filter(task => task.type !== 'query_info').map(task => ({
            key: task.type, label: task.label, onClick: () => void onStartTask(task.type, selectedIds),
          })),
          { type: 'divider' },
          { key: 'remove', label: '批量删除', danger: true, disabled: deleting, onClick: () => onDeleteSelected(selectedIds) },
        ]}}>
          <Button>更多</Button>
        </Dropdown>
      </aside>}
    </div>
  )
}
