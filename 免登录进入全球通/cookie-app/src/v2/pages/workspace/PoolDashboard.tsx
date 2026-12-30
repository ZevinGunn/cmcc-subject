import PanelMessage from '../../components/PanelMessage'
import { notifyWorkspaceAccountsChanged } from '../../lib/workspaceApi'
import { lazy, Suspense, useRef, useState } from 'react'
import { Button, Input, Modal, Pagination } from 'antd'
import { ChevronDown, FileUp, GripVertical, Search, Trash2 } from 'lucide-react'
import { Link, useSearchParams } from 'react-router-dom'
import { useBeijingDay } from '../../lib/accountActivity'
import { usePanelControls } from '../../components/PanelProvider'
import { ApiClientError, requestApiJson } from '../../lib/api'
import { usePanelRead } from '../../lib/usePanelRead'
import { authorization, needsActivitySync, readPool, sources, type PoolNumber, verifiedTime } from '../../lib/numberDirectory'
import { readMaintenance, saveOrder, type MaintainedAccount } from '../../lib/accountMaintenance'
import { AccountMaintenance, LoginSource } from './AccountMaintenance'
import { ACTIVITY_ENTRIES } from '../../lib/activityNavigation'

const BatchHarImport = lazy(() => import('../../components/BatchHarImport'))
const SmsLogin = lazy(() => import('./SmsLogin'))
const pageSize = 20
const states = { all: '全部', valid: '有效', login_required: '失效', unconfirmed: '待确认' }
const taskLabels: Record<string, string> = {
  success: '任务成功', exhausted: '次数用尽', already_done: '已完成', paused: '已暂停', completed: '已完成', running: '执行中', missed: '已错过', failed: '失败',
  scheduled: '已计划', stopped: '已停止', interrupted: '中断', requested: '有请求记录',
}
type Action = { accountId: string; slug: string; at: number; httpStatus: number }
type RecordItem = NonNullable<PoolNumber['activities']>[number]
const names = new Map(ACTIVITY_ENTRIES.map(entry => [entry.slug, entry.label]))

async function readHistory(signal: AbortSignal) {
  const response = await fetch('/api/workspace/activities-app/integration/number-activities', {
    signal, cache: 'no-store', headers: { 'X-Workspace-Client': '1' },
  })
  if (!response.ok) throw response
  const result = await response.json()
  if (!Array.isArray(result.actions)) throw new Error()
  const events = new Map<string, RecordItem[]>()
  for (const row of result.actions as Action[]) {
    const name = names.get(row.slug)
    const timestamp = new Date(row.at * 1000)
    if (!name || !Number.isFinite(row.at) || !Number.isFinite(timestamp.getTime())) continue
    const items = events.get(row.accountId) || []
    items.push({ name, at: timestamp.toISOString(), state: row.httpStatus >= 400 ? 'failed' : 'requested' })
    events.set(row.accountId, items)
  }
  return events
}

function NumberHistory({ number: n }: { number: PoolNumber }) {
  const { data, failed, retry, loading } = usePanelRead(readHistory, { pollMs: 0, dependsOnAccounts: true })
  const activity = [...(n.activities || []), ...n.sources.flatMap(s => data?.get(s.id) || [])]
    .sort((a,b) => Date.parse(b.at) - Date.parse(a.at))
  return <section><h3>近期活动记录</h3>
    {failed && <><PanelMessage type="warning" text={data ? '活动记录更新失败。已保留上次结果。' : '活动记录更新失败。'} />
      <button type="button" disabled={loading} onClick={retry}>重试</button></>}
    {!data && !failed && <p className="sr-only" role="status">正在读取活动记录…</p>}
    {data && !activity.length && !failed && '暂无可关联的活动记录'}
    {activity.map((item, i) =>
      <div key={i}>{item.name} · {taskLabels[item.state] || '待核对'}<small>{verifiedTime(item.at)}</small></div>
    )}
  </section>
}

type OrderControl = {
  total: number
  onMove?: (id: string, to: number) => void
}

function NumberRow({ number: n, missing, current, open, onRemove, locked, onUpdated, account, position, order }: {
  account?: MaintainedAccount; position: number; order: OrderControl; onUpdated: () => void
  onRemove: (n: PoolNumber) => void; locked: boolean
  number: PoolNumber; missing: string[]; current: boolean; open: boolean
}) {
  const [expanded, setExpanded] = useState(open)
  const draggable = !!account && !!order.onMove && order.total > 1 && !locked
  const unknown = missing.includes('账号中心') || !current
  const pendingSync = !unknown && needsActivitySync(n)
  const checkin = unknown ? undefined : n.checkinToday
  const welfare = unknown ? undefined : n.welfareToday
  const welfareText = welfare === 'completed' ? '已完成' : welfare === 'failed' ? '失败'
    : pendingSync ? '待同步' : !unknown && !welfare && !n.sources.some(s => s.kind === 'module') ? '未关联' : '待确认'
  const checkinText = checkin === 'signed' ? '已签到' : checkin === 'unsigned' ? '未签到'
    : pendingSync ? '待同步' : !unknown && !checkin && !n.sources.some(s => s.kind === 'module') ? '未关联' : '待确认'
  const recharge = n.recharge === 'unconfirmed' && n.rechargeSession
    ? { pending: '待预热验证', preparing: '预热中', retry: '会话异常' }[n.rechargeSession] : undefined
  const rechargeText = missing.includes('周三充值日') ? '待确认' : recharge || authorization(n.recharge)
  const checkinId = n.sources.find(s => s.kind === 'module')?.moduleAccountId
  const columns = [
    ['灵犀口令', authorization(n.lingxi), n.lingxi, '/v2/workspace/commands'],
    ['签到有礼', checkinText, checkin, '/v2/activities/checkin' + (checkinId ? '?account=' + encodeURIComponent(checkinId) : '')],
    ['福利官', welfareText, welfare, '/v2/modules/lingxi-welfare'],
    ['周三充值日', rechargeText, missing.includes('周三充值日') ? undefined : n.recharge, '/v2/activities/recharge'],
  ] as const
  return <article onDragOver={event => {
      if (draggable && event.dataTransfer.types.includes('application/x-cmcc-account')) event.preventDefault()
    }} onDrop={event => {
      if (!draggable) return
      event.preventDefault()
      order.onMove?.(event.dataTransfer.getData('application/x-cmcc-account'), position)
    }}>
    <div className="pool-row">
      <div className="pool-identity">
        {draggable && <span draggable title="拖动调整顺序，也可在详情中移动" aria-hidden="true"
          onDragStart={event => {
            event.dataTransfer.effectAllowed = 'move'
            event.dataTransfer.setData('application/x-cmcc-account', account.id)
          }}><GripVertical size={16} /></span>}
        <div><strong>{n.phoneMasked}</strong>{position === 0 && <span className="pool-primary">主号</span>}
          <small>{account?.name || [...new Set(n.sources.map(s => sources[s.kind]))].join('、')}</small>
        </div>
      </div>
      <span className="pool-app" data-state={n.health}>App {states[n.health as keyof typeof states] || '待确认'}</span>
      {columns.map(([label,text,state,href]) => (
        <Link key={label} to={href} aria-label={label + ' ' + text} data-state={state}>
          <small>{label}</small>{text}
        </Link>
      ))}
      <span className="pool-actions">
        <button type="button" aria-label={n.phoneMasked + ' 来源与记录'} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起' : '详情'}<ChevronDown size={14}/></button>
        {n.removalVersion && <button type="button" className="pool-remove" title="删除账号"
          disabled={locked || missing.includes('账号中心')} aria-label={'删除账号 ' + n.phoneMasked} onClick={() => onRemove(n)}>
          <Trash2 size={16} aria-hidden="true" /></button>}
      </span>
    </div>
    {expanded && <div className="pool-detail">
      <section><h3>登录来源与核对时间</h3>
        {pendingSync && <p>该号码的旧短信登录尚未同步到签到和福利官。使用“验证 / 换票”核对后同步。同步后，按全部有效号码执行的自动任务可能纳入此号码。</p>}
        {n.sources.map(s => s.kind === 'module' ?
          <div key={s.id}>{sources[s.kind]} · App {authorization(s.health)}<small>App · {verifiedTime(s.checkedAt)}</small></div> :
          <LoginSource key={s.id} source={s} phoneMasked={n.phoneMasked} locked={locked} onUpdated={onUpdated} />)}
        {account && <AccountMaintenance key={account.id} account={account} locked={locked}
          position={position} {...order} onUpdated={onUpdated} />}
        {n.welfareSelected != null && !missing.includes('账号中心') && <div>
          福利官 · {n.welfareSelected ? '已选入计划' : '未选入计划'} · 近期授权{authorization(n.welfare)}
        </div>}
        <small>登录、活动授权与当日完成情况分别核对。请求记录仅代表发出请求。</small>
      </section>
      <NumberHistory number={n} />
    </div>}
  </article>
}

export default function PoolDashboard() {
  const { data: directory, failed: failure, retry, loading } = usePanelRead(readPool, { dependsOnAccounts: true })
  const maintenance = usePanelRead(readMaintenance, { dependsOnAccounts: true })
  const [params, setParams] = useSearchParams()
  const focused = params.get('number') || params.get('account')
  function clearFocus() {
    if (focused) setParams(previous => {
      previous.delete('number'); previous.delete('account')
      return previous
    }, { replace: true })
  }
  const [modal, setModal] = useState<'sms' | 'har'>()
  const [loginBusy, setLoginBusy] = useState('')
  const today = useBeijingDay()
  const [page, setPage] = useState(1)
  const top = useRef<HTMLElement>(null)
  const [filter, setFilter] = useState('all')
  const [query, setQuery] = useState('')
  const { refresh, isLive } = usePanelControls()
  const canImport = !!maintenance.data && !params.has('publicLinkId') && !params.has('link')
  const syncOnWrite = () => { if (!isLive) refresh() }
  const [removing, setRemoving] = useState<PoolNumber | null>(null)
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const [notice, setNotice] = useState<{ removed?: string; text: string; success?: boolean }>()
  const missing = directory?.unavailable ?? []
  const accounts = maintenance.failed ? [] : maintenance.data?.accounts || []
  const positions = new Map(accounts.map((a, index) => [a.id, index]))
  const rows = (directory?.numbers ?? []).map(number => {
    const id = number.sources.find(s => s.kind === 'module')?.moduleAccountId
    const position = id ? positions.get(id) ?? -1 : -1
    return { number, position, account: position >= 0 ? accounts[position] : undefined }
  }).sort((a, b) => (a.position < 0 ? accounts.length : a.position) - (b.position < 0 ? accounts.length : b.position))
  const incomplete = failure || missing.includes('账号中心')
  const canMove = !incomplete && !maintenance.failed && !busy && !focused && !query && filter === 'all'
    && accounts.length === rows.filter(row => row.account).length

  async function move(id: string, to: number) {
    const from = positions.get(id)
    if (from === undefined || !canMove || to === from || to < 0 || to >= accounts.length || pending.current) return
    const ids = accounts.map(a => a.id)
    ids.splice(from, 1)
    ids.splice(to, 0, id)
    pending.current = true
    setBusy(true)
    try {
      const text = await saveOrder(ids)
      setNotice({ text: text || '账号顺序已保存。', success: true })
      setPage(Math.floor(to / pageSize) + 1)
      syncOnWrite()
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : '账号顺序保存失败，请刷新核对。' })
      maintenance.retry()
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const stale = incomplete || !removing?.removalVersion || !rows.some(({ number: n }) =>
    n.id === removing.id && n.removalVersion === removing.removalVersion)
  async function confirmRemoval() {
    if (pending.current || stale || !removing) return
    pending.current = true
    setBusy(true)
    try {
      const result = await requestApiJson<{ removed: boolean; id: string }>(
        '/api/workspace/v1/number-pool/' + encodeURIComponent(removing.id), 'DELETE',
        { version: removing.removalVersion }, { headers: { 'X-Workspace-Client': '1' }, signal: AbortSignal.timeout(45000) })
      if (result?.removed !== true || result.id !== removing.id) throw new Error()
      notifyWorkspaceAccountsChanged()
      setNotice({ success: true, removed: removing.removalVersion, text: '已从账号中心删除 ' + removing.phoneMasked })
      clearFocus()
    } catch (error) {
      const known = ['BUSY', 'MODULE_UNAVAILABLE', 'REVISION_CONFLICT', 'REMOVAL_PARTIAL', 'MODULE_UNCONFIRMED', 'DIRECTORY_FORBIDDEN']
      setNotice({ text: error instanceof ApiClientError && known.includes(error.errorCode || '')
        ? error.message : '暂时无法确认删除结果，请刷新目录核对。' })
    } finally {
      setRemoving(null)
      pending.current = false
      setBusy(false)
      refresh()
    }
  }
  const current = !directory?.day || directory.day === today
  const visible = rows.filter(({ number: n, account }) => (!focused || n.id === focused ||
      n.sources.some(s => s.id === focused || s.moduleAccountId === focused))
    && (filter === 'all' || (n.health || 'unconfirmed') === filter)
    && (n.phoneMasked.includes(query.trim()) || account?.name?.includes(query.trim())))
  const index = Math.min(page, Math.max(1, Math.ceil(visible.length / pageSize)))
  const pageRows = visible.slice((index - 1) * pageSize, index * pageSize)
  return <section ref={top} className="number-directory panel-surface" aria-label="号码状态与活动">
    <div className="pool-toolbar">
      <div><h2>号码状态与活动</h2><p>App 每日 08:00 检测，遇周三抢券顺延 · 北京时间 {today}</p></div>
      <div className="pool-tools">
        <Button type="primary" disabled={!canImport} icon={<FileUp size={16} />} onClick={() => setModal('har')}>导入 HAR 抓包</Button>
        <Button disabled={!canImport} onClick={() => setModal('sms')}>短信登录</Button>
        <Button disabled={loading || maintenance.loading} onClick={refresh}>刷新列表</Button>
      </div>
    </div>
    <Suspense fallback={null}>
      {canImport && modal === 'har' && <BatchHarImport open onClose={() => setModal(undefined)} onUpdated={syncOnWrite} />}
      {canImport && modal === 'sms' && <Modal title="短信登录" open footer={null} width={440} closable={!loginBusy} keyboard={!loginBusy}
        onCancel={() => { if (!loginBusy) setModal(undefined) }}>
        <SmsLogin busy={loginBusy} onBusy={setLoginBusy} onUpdated={syncOnWrite} />
      </Modal>}
    </Suspense>
    <div className="pool-filters" role="group" aria-label="筛选 App 登录状态">
      {Object.entries(states).map(([key, label]) => <button type="button" key={key}
        aria-pressed={key === filter} onClick={() => { setFilter(key); setPage(1); clearFocus() }}>
        {label} <b>{directory ? rows.filter(({ number: n }) => key === 'all' || (n.health || 'unconfirmed') === key).length : '—'}</b>
      </button>)}
      <Input aria-label="查找号码" prefix={<Search size={15} />} placeholder="搜索号码或备注" allowClear value={query}
        onChange={e => { setQuery(e.target.value); setPage(1); clearFocus() }} />
    </div>
    {maintenance.failed && <button type="button" disabled={maintenance.loading} onClick={maintenance.retry}>重试读取账号保活</button>}
    <PanelMessage type="warning" text={maintenance.failed ? '账号保活信息暂不可用，请核对管理员权限或重试。' : maintenance.data?.warning} />
    <PanelMessage type={notice?.success ? 'success' : 'warning'} text={notice?.text} />
    {focused && <p><button type="button" className="text-blue-700" onClick={clearFocus}>查看全部号码</button></p>}
    {!current && <PanelMessage type="warning" text={'目录记录日期为 ' + directory?.day + '，今天的结果仍待核对。'} />}
    {failure && <><PanelMessage type="error" text={directory ? '无法读取最新检测结果。已保留上次读取的目录。' : '无法读取最新检测结果。'} />
      <button type="button" className="text-blue-700" disabled={loading} onClick={retry}>重试</button></>}
    {!!missing.length && <PanelMessage type="warning" text={missing.join('、') + '暂不可用，相关授权及记录尚未确认。'} />}
    <div className="pool-row pool-header" aria-hidden="true"><span>号码 / 备注</span><span>App 登录</span><span>灵犀授权</span><span>签到有礼</span><span>福利官</span><span>充值日授权</span><span>操作</span></div>
    {!directory && !failure && <p role="status" className="sr-only">正在读取账号</p>}
    {directory && !visible.length && <p role="status">{rows.length ? '没有匹配的号码' : '暂无已接入号码'}</p>}
    {pageRows.map(({ number, account, position }) => <NumberRow key={number.id + (focused || '')}
      number={number} missing={missing} current={current} open={!!focused}
      account={account} position={position}
      order={{ total: accounts.length, onMove: canMove ? move : undefined }} onUpdated={syncOnWrite}
      onRemove={n => { setNotice(undefined); setRemoving(n) }}
      locked={busy || failure || (!!notice?.removed && notice.removed === number.removalVersion)} />)}
    <Modal open={!!removing} title="删除账号" okText="确认删除" cancelText="取消"
      okButtonProps={{ danger: true, disabled: stale }} cancelButtonProps={{ disabled: busy }}
      confirmLoading={busy} closable={!busy} keyboard={!busy} onOk={confirmRemoval}
      onCancel={() => { if (!pending.current) setRemoving(null) }}>
      {removing && <div className="pool-remove-confirm">
        <p><strong>{removing.phoneMasked}</strong> · {[...new Set(removing.sources.map(s => sources[s.kind]))].join('、')}</p>
        <p>将删除该号码在账号中心的全部登录缓存，清理关联活动状态和待办，并停止该号待执行的灵犀任务。移除后没有账号的口令计划将停用。</p>
        <p>灵犀任务与对话历史会保留。手机登录和独立业务账号不受影响。删除后需重新登录或导入才能恢复使用。</p>
        {stale && !busy && <p role="alert">账号信息有变化，请取消并刷新目录后再确认。</p>}
      </div>}
    </Modal>
    {visible.length > pageSize && <Pagination className="pool-pages" simple={{readOnly: true}}
      pageSize={pageSize} current={index} total={visible.length} showSizeChanger={false}
      onChange={next => { setPage(next); top.current?.scrollIntoView({ block: 'start' }) }} />}
  </section>
}
