import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { App, Button, Dropdown, Empty, Input, Tabs } from 'antd'
import { CheckCircle2, ChevronDown, Clock3, HelpCircle, RefreshCw, Search } from 'lucide-react'
import { usePanelRead } from '../lib/usePanelRead'
import PanelMessage from '../components/PanelMessage'
import { activityHref } from '../lib/activityNavigation'
import './checkin.css'

const path = activityHref('checkin')
const ActivityLogs = lazy(() => import('../components/ActivityLogs'))
const states = {
  signed: { label: '已签到', Icon: CheckCircle2 },
  unsigned: { label: '未签到', Icon: Clock3 },
  unknown: { label: '待确认', Icon: HelpCircle },
}
type State = keyof typeof states
type Account = {
  id: string
  phone_masked: string
  eligible: boolean
  authorization_note?: string
  running: boolean
  today_state: State
  month_count: number | null
  last_signin_at: string | null
  signin_enabled: boolean
  more_history?: boolean
  history: { time: string; state: string; message: string }[]
}
type Summary = { day: string; server_time: string; accounts: Account[] }
type Filter = 'all' | State
const filters: Filter[] = ['all', 'signed', 'unsigned', 'unknown']

async function readSummary(signal: AbortSignal, account?: string): Promise<Summary> {
  const query = account ? 'account=' + encodeURIComponent(account) : 'latest=1'
  const response = await fetch('/api/modules/cmcc-1/api/checkin/summary?' + query, { signal, cache: 'no-store' })
  if (!response.ok) throw response
  const data: Summary = await response.json()
  if (!data.day || !data.server_time || !Array.isArray(data.accounts) ||
      data.accounts.some(a => !a.id || !Array.isArray(a.history) || !Object.prototype.hasOwnProperty.call(states, a.today_state))) {
    throw new Error('签到数据不完整')
  }
  return data
}

// 接口统一返回带 +08:00 的北京时间，页面不跟随浏览器时区切换。
function stamp(value: string | null, day: string) {
  if (!value) return '暂无记录'
  return value.startsWith(day) ? value.slice(11, 19) : value.slice(0, 19).replace('T', ' ')
}

function CheckinHistory({ row, refresh }: { row: Account; refresh: () => void }) {
  const [records, setRecords] = useState(row.history)
  const [status, setStatus] = useState(row.more_history ? 'loading' : 'ready')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!row.more_history) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      controller.abort()
      setStatus('failed')
    }, 8000)
    queueMicrotask(async () => {
      if (controller.signal.aborted) return
      try {
        const { accounts } = await readSummary(controller.signal, row.id)
        if (controller.signal.aborted) return
        if (accounts.length !== 1 || accounts[0].id !== row.id) throw new Error()
        setRecords(accounts[0].history)
        setStatus('ready')
      } catch (error) {
        if (controller.signal.aborted) return
        setStatus('failed')
        if (error instanceof Response && [401, 403].includes(error.status)) refresh()
      } finally { window.clearTimeout(timer) }
    })
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [row.id, row.more_history, attempt, refresh])
  return <>
    {!records.length && <p>暂无签到日志</p>}
    {records.map((entry, i) => <div key={i}>
      <time dateTime={entry.time}>{entry.time.slice(0, 19).replace('T', ' ')}</time>
      <span>{entry.message}</span>
    </div>)}
    {status === 'loading' && <p role="status" className="sr-only">正在读取历史记录…</p>}
    {status === 'failed' && <p><PanelMessage type="warning" text="历史记录暂时不可用。" />
      <Button size="small" onClick={() => { setStatus('loading'); setAttempt(n => n + 1) }}>重试</Button></p>}
  </>
}

type ListState = {filter: Filter; query: string; expanded: string; limit: number; anchor?: string}
function canSign(row: Account) {
  return row.eligible && !row.running && row.today_state === 'unsigned'
}
function CheckinReport({ onChoose, saved, summary }: {
  onChoose: (row: Account) => void
  saved: ListState
  summary: ReturnType<typeof usePanelRead<Summary>>
}) {
  const { data, failed, loading, retry } = summary
  const [filter, setFilter] = useState<Filter>(saved.filter)
  const [query, setQuery] = useState(saved.query)
  const [expanded, setExpanded] = useState(saved.expanded)
  const [limit, setLimit] = useState(saved.limit)
  useEffect(() => { Object.assign(saved, {filter, query, expanded, limit}) }, [saved, filter, query, expanded, limit])
  useEffect(() => {
    if (!data || !saved.anchor) return
    const row = document.getElementById('checkin-row-' + saved.anchor)
    if (!row) return
    if (row) {
      row.scrollIntoView({ block: 'center' })
      row.focus({ preventScroll: true })
    }
    saved.anchor = undefined
  }, [data, saved, limit])
  const rows = data?.accounts ?? []
  const position=rows.findIndex(r=>r.id===expanded)
  useEffect(()=>{ if (saved.anchor && position>=limit) setLimit(position+1) },[saved,position,limit])
  const counts = { all: rows.length, signed: 0, unsigned: 0, unknown: 0 }
  for (const row of rows) counts[row.today_state]++
  const results = rows.filter(row => (filter === 'all' || row.today_state === filter)
    && row.phone_masked.includes(query.trim()))
  return <section className="panel-surface checkin-report" aria-label="号码签到记录">
    {failed && <PanelMessage type="warning" text={data ? '刷新失败，当前显示上次记录，暂不可签到。' : '无法读取签到记录，请检查授权或服务状态。'} />}
    <div className="checkin-tools">
      <div role="group" aria-label="筛选签到状态">
        {filters.map(key => <button key={key} type="button" aria-pressed={filter === key}
          onClick={() => { setFilter(key); setLimit(30) }}>
          {key === 'all' ? '全部' : states[key].label} <strong>{data ? counts[key] : '—'}</strong>
        </button>)}
      </div>
      <div className="checkin-updated">
        {data ? <small>北京时间 {data.day} · {stamp(data.server_time, data.day)} 更新{failed && ' · 上次记录'}</small>
          : !failed && <span role="status" className="sr-only">正在读取签到记录…</span>}
        <Button size="small" type="link" loading={loading} onClick={retry} icon={<RefreshCw size={14} />}>{failed ? '重试' : '刷新'}</Button>
      </div>
      <Input prefix={<Search size={15} />} value={query} allowClear placeholder="搜索号码尾号" aria-label="搜索号码尾号"
        onChange={e => { setQuery(e.target.value); setLimit(30) }} />
    </div>
    {data && !rows.length && <Empty description="暂无可用号码"><Link to="/v2/modules/accounts">前往账号中心</Link></Empty>}
    {!!rows.length && !results.length && <Empty description="没有匹配的号码">
      <Button onClick={() => { setQuery(''); setFilter('all') }}>清空筛选</Button>
    </Empty>}
    <ul className="checkin-list" aria-busy={loading}>{results.slice(0, limit).map((row, index) => {
      const { label, Icon } = states[row.today_state]
      const open = expanded === row.id
      const last = row.history[0]
      return <li key={row.id} id={'checkin-row-' + row.id} tabIndex={-1}>
        <div className="checkin-row">
          <div className="checkin-identity"><strong>{row.phone_masked}</strong>
            <span className="checkin-state" data-state={row.today_state}><Icon size={15} />{label}</span>
            <small>{!row.eligible ? row.authorization_note || '需核对授权' : row.running ? '正在执行' : row.signin_enabled ? '自动签到已开' : '自动签到已关'}</small>
          </div>
          <div><small>本月累计</small><span>{row.month_count === null ? '待确认' : row.month_count + ' 次'}</span></div>
          <div><small>最近执行</small><span>{stamp(row.last_signin_at, data.day)}</span></div>
          <div><small>最近记录{last && !last.time.startsWith(data.day) ? ' · ' + last.time.slice(5, 10) : ''}</small>
            <span>{last ? last.message : '暂无记录'}</span></div>
          <div className="checkin-actions">
            {!row.eligible ? <Link to="/v2/modules/accounts">检查授权</Link>
              : canSign(row) ? <Button type="primary" disabled={failed} onClick={() => onChoose(row)}
                aria-label={row.phone_masked + ' 一键签到'}>一键签到</Button>
              : row.today_state === 'unknown' && !row.running && <button type="button" onClick={() => onChoose(row)}>查看详情</button>}
            <button type="button" aria-expanded={open} aria-controls={open ? 'checkin-log-' + index : undefined}
              aria-label={row.phone_masked + ' 签到日志'} onClick={() => setExpanded(open ? '' : row.id)}>
              签到日志 <ChevronDown size={15} />
            </button>
          </div>
        </div>
        {open && <div id={'checkin-log-' + index} className="checkin-log">
          <Link className="inline-block py-2 text-sm text-blue-700" to={path + '?view=logs'}
            state={{ tail: row.phone_masked.slice(-4) }}>查看此尾号的执行日志</Link>
          <CheckinHistory key={[row.id, last?.time, last?.state, row.more_history].join('/')} row={row} refresh={retry} />
        </div>}
      </li>
    })}</ul>
    {limit < results.length && <Button onClick={() => setLimit(n => n + 30)}>查看更多 · 还有 {results.length - limit} 个账号</Button>}
  </section>
}

const shortcuts = {
  batch: '批量签到', settings: '配置自动任务', records: '账号记录', beans: '签到专属 AI 豆', team: '组团签到',
}
type Shortcut = keyof typeof shortcuts
type CheckinBridge = {
  version: number
  confirm(id: string, closed: () => void): Promise<boolean>
  open(action: Shortcut): Promise<boolean>
}
type Props = {
  renderManager: (onDocument: (doc: Document) => () => void) => ReactNode
}

export default function CheckinPage({ renderManager }: Props) {
  const { search } = useLocation()
  const navigate = useNavigate()
  const { message } = App.useApp()
  const params = new URLSearchParams(search)
  const target = params.get('view')
  const view = target === 'manage' || target === 'logs' ? target : 'today'
  const fromRecord = params.get('account') || ''
  const saved = useRef<ListState>({filter: 'all', query: '', expanded: fromRecord, anchor: fromRecord, limit: 30})
  const summary = usePanelRead(readSummary, { enabled: view === 'today', dependsOnAccounts: true, freshMs: 0 })
  const candidates = summary.data?.accounts.filter(canSign) ?? []
  const current = useRef<Document>()
  const pending = useRef<Shortcut | Account>()
  const [ready, setReady] = useState(false)
  const [opening, setOpening] = useState(false)
  useEffect(() => {
    if (view !== 'manage') pending.current = undefined
  }, [view])

  // 动作只来自当前点击，不写入 URL，刷新或回退不会再次弹出，更不会提交。
  async function open(doc: Document, action: Shortcut | Account) {
    const bridge = (doc.defaultView as (Window & { panelCheckin?: CheckinBridge }) | null)?.panelCheckin
    const active = () => current.current === doc
    setOpening(true)
    try {
      if (bridge?.version !== 1) throw new Error()
      if (typeof action === 'string') {
        if (!await bridge.open(action) && active()) void message.warning('当前暂时无法打开' + shortcuts[action] + '，请核对账号或关闭已打开的窗口。')
      } else if (canSign(action)) {
        const shown = await bridge.confirm(action.id, () => { if (active()) navigate(path, {replace: true}) })
        if (active() && !shown) void message.warning('当前号码状态已变化，请返回签到列表核对。')
      }
    } catch {
      if (active()) void message.warning('无法打开签到操作，请刷新后重试。')
    } finally {
      if (active()) setOpening(false)
    }
  }
  function choose(action: Shortcut | Account) {
    if (opening || pending.current) return
    if (view === 'manage') {
      if (current.current) void open(current.current, action)
      return
    }
    if (typeof action !== 'string') {
      saved.current.anchor = action.id
      try { sessionStorage.setItem('checkin:selected-account', action.id) } catch { /* 确认框仍会逐号核对。 */ }
    }
    pending.current = action
    navigate(path + '?view=manage')
  }
  function connected(doc: Document) {
    current.current = doc
    setReady(true)
    const action = pending.current
    pending.current = undefined
    if (action) void open(doc, action)
    return () => {
      current.current = undefined
      setOpening(false)
      setReady(false)
    }
  }
  const controls = <div className="checkin-shortcuts" role="group" aria-label="签到常用操作">
    {view === 'today' && <Dropdown trigger={['click']} disabled={summary.failed || !candidates.length}
      menu={{ items: candidates.map(row => ({key: row.id, label: row.phone_masked, onClick: () => choose(row)})),
        style: {maxHeight: '50vh', overflowY: 'auto'} }}>
      <Button disabled={summary.failed || !candidates.length} title="选择未签到号码并确认">立即签到 <ChevronDown size={14} /></Button>
    </Dropdown>}
    {(Object.keys(shortcuts) as Shortcut[]).map(key => <Button key={key} type={key === 'batch' ? 'primary' : 'default'}
      disabled={opening || (view === 'manage' && !ready)} onClick={() => choose(key)}>{shortcuts[key]}</Button>)}
  </div>
  return <div className="checkin-hub">
    <Tabs activeKey={view} tabBarGutter={16} destroyOnHidden
      tabBarExtraContent={<Link to={activityHref('wechat-checkin')}>微信签到</Link>}
      onChange={key => { pending.current = undefined; navigate(key === 'today' ? path : path + '?view=' + key) }}
      items={[
        { key: 'today', label: '今日签到', children: <>{controls}<CheckinReport saved={saved.current} summary={summary} onChoose={choose} /></> },
        { key: 'manage', label: '任务与设置', children: <>{controls}{renderManager(connected)}</> },
        { key: 'logs', label: '执行日志', children: <>{controls}<Suspense fallback={null}><ActivityLogs fixedSlug="checkin" /></Suspense></> },
      ]} />
  </div>
}
