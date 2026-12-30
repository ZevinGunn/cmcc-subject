import { DailyActivities } from '../components/DailyActivities'
import PanelMessage from '../components/PanelMessage'
import type { TaskOverview } from '../lib/taskHistory'
import type { V2Schedule } from '../lib/types'
import { useMemo, useState } from 'react'
import { Button, Checkbox, Empty, Input, Pagination, Select } from 'antd'
import { ArrowRight, ChevronRight, CircleCheck, CircleAlert, ListChecks, Plus, Radio, Search, SlidersHorizontal, UsersRound } from 'lucide-react'
import { usePanelRead } from '../lib/usePanelRead'
import { readCounts } from '../lib/activityAvailability'
import { useShortcuts } from '../components/PanelShortcuts'
import { getTaskStatusDisplay, getTaskTypeLabel } from '../lib/accountHealth'
import { formatBeijingDateTime, formatRelativeTime } from '../lib/format'
import type { V2Account, V2BatchTask, V2TaskType } from '../lib/types'

type Props = {
  overview?:TaskOverview; schedules?:V2Schedule[];scheduleError?:string; scheduleLoading?:boolean
  accounts: V2Account[]; tasks: V2BatchTask[]; loading: boolean; error?: string; taskLoading?: boolean; taskError?: string
  onRefresh: () => void; onNavigate: (path: string) => void
  onOpenAccount: (account: V2Account) => void; onOpenTask: (task: V2BatchTask) => void
  onStartTask?: (type: V2TaskType, ids: string[]) => void; onAddAccount?: () => void
}

const ATTENTION_STATUSES = new Set([
  'invalid',
  'expired',
  'expiring',
  'maintenance',
  'unknown',
])

type DashboardSummary = {
  activeAccounts: V2Account[]
  healthy: number
  attention: V2Account[]
  expiring: V2Account[]
  needsLogin: V2Account[]
  maintenance: V2Account[]
  healthRate: number
  runningTasks: V2BatchTask[]
  disabled: number
  coreReady: number
  qqtReady: number
  yunpanReady: number
  todayFinishedTasks: number
  todaySuccessfulItems: number
}

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
function beijingDayKey(value: string | number | Date): string {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return dayFormat.format(date)
}

export function buildDashboardSummary(
  accounts: V2Account[],
  tasks: V2BatchTask[],
  now: string | number | Date = Date.now(),
): DashboardSummary {
  const activeAccounts = accounts.filter((account) => account.health.status !== 'disabled')
  const healthy = accounts.filter((account) => account.health.status === 'healthy').length
  const attention = accounts.filter((account) => ATTENTION_STATUSES.has(account.health.status))
  const expiring = accounts.filter((account) => account.health.status === 'expiring')
  const needsLogin = accounts.filter((account) =>
    account.health.status === 'invalid' || account.health.status === 'expired',
  )
  const maintenance = accounts.filter((account) => account.health.status === 'maintenance')
  const runningTasks = tasks.filter((task) => task.status === 'pending' || task.status === 'running')
  const todayKey = beijingDayKey(now)
  const todayFinished = tasks.filter((task) => {
    if (task.status === 'pending' || task.status === 'running') return false
    return beijingDayKey(task.finishedAt || task.updatedAt) === todayKey
  })

  return {
    activeAccounts,
    healthy,
    attention,
    expiring,
    needsLogin,
    maintenance,
    healthRate: activeAccounts.length > 0 ? (healthy / activeAccounts.length) * 100 : 0,
    runningTasks,
    disabled: accounts.length - activeAccounts.length,
    coreReady: activeAccounts.filter((account) => account.hasCookie).length,
    qqtReady: activeAccounts.filter((account) => account.credentialHealth.qqt === 'available').length,
    yunpanReady: activeAccounts.filter((account) => account.hasYunpanSession).length,
    todayFinishedTasks: todayFinished.length,
    todaySuccessfulItems: todayFinished.reduce((sum, task) => sum + task.successCount, 0),
  }
}

const PAGE_SIZE = 7
const taskOptions = [
  { value: 'ck_maintenance', label: '缓存维护' },
  { value: 'query_info', label: '查询账号信息' },
  { value: 'refresh_and_sign', label: '刷新并签到' },
]
type Filter = 'all' | 'healthy' | 'attention'

function DashboardAccounts({ accounts, loading, error, onNavigate, onOpenAccount, onStartTask, onAddAccount, summary }:
  Omit<Props, 'tasks' | 'onRefresh' | 'onOpenTask'> & { summary: DashboardSummary }) {
  const [selection, setSelection] = useState<string[]>([])
  const [filter, setFilter] = useState<Filter>('all')
  const [page, setPage] = useState(1)
  const [query, setQuery] = useState('')
  const [taskType, setTaskType] = useState<V2TaskType>('ck_maintenance')
  const selected = new Set(selection)
  const ids = summary.activeAccounts.filter(a => selected.has(a.id)).map(a => a.id)
  const keyword = query.trim().toLowerCase()
  const matches = accounts.filter(a => (filter === 'all' || (filter === 'healthy' ? a.health.status === 'healthy' : ATTENTION_STATUSES.has(a.health.status)))
    && (!keyword || a.phoneMasked.includes(keyword) || a.label?.toLowerCase().includes(keyword)))
  const selectable = matches.filter(a => a.health.status !== 'disabled').map(a => a.id)
  const current = Math.min(page, Math.max(1, Math.ceil(matches.length / PAGE_SIZE)))
  const hidden = ids.length - selectable.filter(id => selected.has(id)).length
  return <section className="panel-surface desk-accounts" aria-busy={loading}>
    <header className="desk-heading">
      <h2>业务账号</h2>
      <div className="desk-links">
        <Button type="text" size="small" icon={<Plus size={15} />} onClick={() => onAddAccount ? onAddAccount() : onNavigate('/v2/accounts')}>添加账号</Button>
        <button onClick={() => onNavigate('/v2/accounts')}>管理<ArrowRight size={14} /></button>
      </div>
    </header>
    <div className="desk-filters">
      <div role="group" aria-label="筛选业务账号">
        {(['all','healthy','attention'] as const).map((key, i) =>
          <button key={key} aria-pressed={filter === key} onClick={() => { setFilter(key); setPage(1) }}>{['全部', '健康', '待处理'][i]}</button>)}
      </div>
      <Input aria-label="搜索业务账号" placeholder="号码或备注" prefix={<Search size={15} />} allowClear
        value={query} onChange={e => { setQuery(e.target.value); setPage(1) }} />
    </div>
    <div className="desk-batch">
      <button onClick={() => setSelection(selectable)} disabled={!selectable.length}>{keyword || filter !== 'all' ? '选择筛选结果' : '选择全部'}</button>
      {ids.length > 0 && <button onClick={() => setSelection([])}>清空</button>}
      <Select aria-label="批量任务类型" value={taskType} onChange={setTaskType} options={taskOptions} />
      <Button type="primary" disabled={loading || !!error || !ids.length || !onStartTask} onClick={() => onStartTask?.(taskType, ids)}>配置执行{!accounts.length && (loading || error) ? '' : ' (' + ids.length + ')'}</Button>
    </div>
    {hidden > 0 && <p className="desk-warning" role="status">已选范围含 {hidden} 个未显示的账号。<button onClick={() => setSelection(selectable.filter(id => selected.has(id)))}>仅保留筛选内已选账号</button></p>}
    <div className="desk-account-row desk-thead"><span>账号 / 备注</span><span>登录状态</span><span>最后更新</span></div>
    {matches.slice((current-1)*PAGE_SIZE, current*PAGE_SIZE).map(account => {
      const disabled = account.health.status === 'disabled'
      const label = account.label?.replace(/1\d{10}/g, phone => phone.slice(0,3) + '****' + phone.slice(-4))
      return <div className="desk-account-row" key={account.id} data-selected={!disabled && selected.has(account.id)}>
        <Checkbox aria-label={'选择 ' + account.phoneMasked} disabled={disabled} checked={!disabled && selected.has(account.id)}
          onChange={e => setSelection(e.target.checked ? [...ids, account.id] : ids.filter(id => id !== account.id))} />
        <button aria-label={'查看账号 ' + account.phoneMasked} onClick={() => onOpenAccount(account)}>
          <span><strong>{account.phoneMasked}</strong>{label && label !== account.phoneMasked && <small>{label}</small>}</span>
          <span className="desk-status" data-tone={account.health.tone}>{account.health.label}</span>
          <time title={formatBeijingDateTime(account.updatedAt)}>{formatRelativeTime(account.updatedAt)}</time>
          <ChevronRight size={15} />
        </button>
      </div>
    })}
    {!loading && !error && !matches.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={accounts.length ? '没有匹配的账号' : '尚未添加业务账号'} />}
    <footer className="desk-footer">
      <span>共 {!accounts.length && (loading || error) ? '—' : matches.length} 个</span>
      <Pagination simple={{ readOnly: true }} size="small" hideOnSinglePage current={current} total={matches.length} onChange={setPage} pageSize={PAGE_SIZE} showSizeChanger={false} />
    </footer>
  </section>
}

export default function V2Dashboard({ accounts, tasks, overview, schedules=[], scheduleError, scheduleLoading=false, loading, error, taskLoading = loading, taskError, onRefresh, onNavigate, onOpenAccount, onOpenTask, onStartTask, onAddAccount }: Props) {
  const { data: shared, failed: sharedError } = usePanelRead(readCounts, { dependsOnAccounts: true, timeoutMs: 8000 })
  const { shortcuts, openSearch } = useShortcuts()
  const summary = useMemo(() => buildDashboardSummary(accounts, tasks), [accounts, tasks])
  const unavailable = !accounts.length && (loading || !!error)
  const tasksUnavailable = !overview
  const failure = [...new Set([error, taskError].filter(Boolean))].join('。')
  const metrics = [
    { label: '业务账号', value: accounts.length, detail: '已停用 ' + summary.disabled + ' 个', icon: UsersRound, tone: 'blue', path: '/v2/accounts' },
    { label: '业务账号健康', value: summary.healthy, detail: '全球通授权 ' + summary.qqtReady + ' 个', icon: CircleCheck, tone: 'green', path: '/v2/accounts?status=healthy' },
    { label: '业务登录待处理', value: summary.attention.length, detail: '需重新登录 ' + summary.needsLogin.length + ' 个', icon: CircleAlert, tone: 'amber', path: '/v2/accounts?status=attention' },
    { label: '运行中任务', value: overview?.runningCount, detail: '今日已结束 ' + overview?.todayFinishedTasks + ' 批', icon: Radio, tone: 'purple', path: '/v2/tasks?status=active' },
  ]
  return <div className="desk">
    <PanelMessage type="error" text={failure} />
    {failure && <Button size="small" onClick={onRefresh} loading={loading || taskLoading}>重试</Button>}
    <DailyActivities scheduleLoading={scheduleLoading} schedules={schedules} error={scheduleError}/>
    <section className="desk-metrics" aria-label="账号与任务概况">
      {metrics.map(({label,value,detail,icon: Icon,tone,path},i) => {
        const missing = i === 3 ? tasksUnavailable : unavailable
        return <button key={label} onClick={() => onNavigate(path)} data-tone={tone}>
          <span className="desk-metric-icon"><Icon size={20} /></span>
          <span>{label}<strong>{missing ? '—' : value}</strong></span>
          <small>{missing ? (i === 3 ? taskLoading : loading) ? '—' : '数据暂不可用' : detail}</small>
        </button>
      })}
    </section>
    <div className="desk-grid" aria-label="账号与执行结果" role="region">
      <div className="desk-tools">
        <details className="panel-surface hub-details"><summary>业务账号与批量操作 · {unavailable?'—':accounts.length}</summary>
          <DashboardAccounts {...{ accounts, summary, loading, error, onNavigate, onOpenAccount, onStartTask, onAddAccount }} />
        </details>
        <section className="panel-surface desk-favorites">
          <header className="desk-heading"><h2>常用入口</h2><button onClick={openSearch}><SlidersHorizontal size={14} />自定义</button></header>
          <div className="desk-shortcuts">
            {shortcuts.map(entry => <button key={entry.href} data-panel-href={entry.href} onClick={() => onNavigate(entry.href)}>
              <entry.icon size={19} strokeWidth={1.8}/>{entry.label.replace(' · 话费券','')}
            </button>)}
            {!shortcuts.length && <button onClick={openSearch}><Plus size={18} />添加常用入口</button>}
          </div>
        </section>
      </div>
      <aside>
        <section className="panel-surface" aria-busy={taskLoading}>
          <header className="desk-heading"><h2>最近执行</h2><button onClick={() => onNavigate('/v2/tasks')}>全部记录<ArrowRight size={14} /></button></header>
          <div className="desk-task-meta"><ListChecks size={16} />今日成功账号项 <b>{tasksUnavailable ? '—' : overview?.todaySuccessfulItems}</b></div>
          {!taskLoading && !taskError && !tasks.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无执行记录" />}
          {tasks.slice(0, 4).map(task => {
            const status = getTaskStatusDisplay(task)
            return <button key={task.id} className="desk-task" onClick={() => onOpenTask(task)}>
              <strong>{getTaskTypeLabel(task.type)}</strong>
              <span className="desk-status" data-tone={status.tone}>{status.label}</span>
              <small>完成 {task.completedCount} / {task.totalCount} · 成功 {task.successCount}{task.failedCount > 0 && <em> · 失败 {task.failedCount}</em>}</small>
              <time title={formatBeijingDateTime(task.updatedAt)}>{formatRelativeTime(task.updatedAt)}</time>
              {!status.isTerminal && <progress value={task.completedCount} max={task.totalCount || 1} />}
            </button>
          })}
        </section>
        <section className="panel-surface desk-authorizations">
          <header className="desk-heading"><h2>账号接入</h2><button onClick={() => onNavigate('/v2/modules/accounts')}>账号中心<ArrowRight size={14} /></button></header>
          <div>活动授权 {shared ? (shared.total?shared.available + ' / ' + shared.total + ' 可用':'未关联工作台') + (sharedError ? ' · 上次结果' : '')
            : sharedError ? '暂不可用' : '—'}</div>
          <div>核心 CK 已保存 {unavailable ? '—' : summary.coreReady} · 云盘已接入 {unavailable ? '—' : summary.yunpanReady}</div>
          <button onClick={() => onNavigate('/v2/workspace/accounts')}>App 登录与 HAR 导入<ChevronRight size={15} /></button>
        </section>
      </aside>
    </div>
  </div>
}
