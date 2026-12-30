import { useCallback, useState } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { Button, Input } from 'antd'
import PanelMessage from './PanelMessage'
import { ArrowLeft, RefreshCw, Search } from 'lucide-react'
import { fetchLogs, ledgerActivities, ledgerHref, logActivities, logsHref, type ActivityLog } from '../lib/activityLedger'
import { usePanelRead } from '../lib/usePanelRead'
import { usePanelControls } from './PanelProvider'
import './activityLogs.css'

const source = { activities: '活动工作台', modules: '共享活动', workspace: '灵犀工作台', panel: '面板' }
const labels = { done: '已确认', failed: '失败', skipped: '已跳过', auth: '需授权',
  ineligible: '不符合条件', unknown: '待确认', pending: '等待中', running: '执行中' }
const stamp = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
})
function time(value?: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return '原记录未标时间'
  if (value.length === 10) return value + '（仅日期）'
  const date = new Date(value)
  return stamp.format(date) + '.' + String(date.getUTCMilliseconds()).padStart(3, '0')
}

function LogLine({ row, selectPhone }: { row: ActivityLog; selectPhone: (phone: string) => void }) {
  const meta = [
    row.sequence != null && '第 ' + row.sequence + ' 次',
    row.submitted === true ? '已发起' : row.submitted === false ? '未提交' : '',
    row.code && '响应码 ' + row.code,
    row.durationMs != null && row.durationMs + '\u00a0ms',
  ].filter(Boolean)
  return <li data-state={row.state}>
    <time dateTime={row.at || undefined}>{time(row.at)}
      {row.receivedAt && <small>发起时间</small>}{row.sentAt && <small>记录时间</small>}</time>
    {row.phoneMasked ? <button type="button" title="按此尾号筛选全部记录"
      onClick={() => selectPhone(row.phoneMasked!.slice(-4))}>{row.phoneMasked}</button> : <span>原号码未关联</span>}
    <strong>{labels[row.state] ?? '待确认'}</strong>
    <div className="log-result"><b>{row.taskKind}</b> · {row.detail}
      {meta.length > 0 && <span>　{meta.join(' · ')}</span>}
      <small>{source[row.channel]}{row.batch && ' · 计划时间 ' + time(row.batch)}
        {row.sentAt && ' · 发起 ' + time(row.sentAt)}
        {row.receivedAt && ' · 返回 ' + time(row.receivedAt)}</small>
    </div>
  </li>
}

export default function ActivityLogs({ fixedSlug }: { fixedSlug?: string }) {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const activity = logActivities.find(a => a.slug === (fixedSlug ?? params.get('slug')))
  const slug = activity?.slug ?? ''
  const [page, setPage] = useState(1)
  const tail = useLocation().state?.tail
  const [phone, setPhone] = useState(() => typeof tail === 'string' && /^\d{4}$/.test(tail) ? tail : '')
  const [input, setInput] = useState(phone)
  const [day, setDay] = useState('')
  const [issues, setIssues] = useState(false)
  const { isLive } = usePanelControls()
  const read = useCallback((signal: AbortSignal) => fetchLogs(signal, slug, page, phone, day), [slug, page, phone, day])
  const { data, loading, failed, retry, updatedAt } = usePanelRead(read, {
    localOnly: true, dependsOnAccounts: true, enabled: !!slug, freshMs: 2500, pollMs: page === 1 ? 5000 : 0,
  })
  function selectPhone(next: string) {
    setInput(next)
    setPhone(next)
    setPage(1)
  }
  const rows = data?.records || []
  const attention = rows.filter(r => !['done', 'running', 'pending'].includes(r.state))
  const visible = issues ? attention : rows
  const missing = data?.unavailable || []
  return <section className="activity-logs" aria-label="逐号执行日志">
    {!fixedSlug && <header>
      <h2>执行日志</h2>
      <div className="log-actions">
        {activity && <Link to={activity.href}><ArrowLeft size={15} aria-hidden />返回{activity.label}</Link>}
        <Link to={ledgerHref(ledgerActivities.some(a => a.slug === slug) ? slug : '')}>计划与记录</Link>
      </div>
    </header>}
    <form onSubmit={e => { e.preventDefault(); selectPhone(input) }}>
      {!fixedSlug && <select aria-label="选择活动日志" value={slug} onChange={e => navigate(logsHref(e.target.value), { replace: true })}>
        {!activity && <option value="">请选择活动</option>}
        {logActivities.map(a => <option key={a.slug} value={a.slug}>{a.label}</option>)}
      </select>}
      <input type="date" aria-label="按北京时间筛选日期" value={day} onChange={e => { setDay(e.target.value); setPage(1) }} />
      <Input prefix={<Search size={15} aria-hidden />} aria-label="搜索号码尾号" inputMode="numeric" maxLength={4}
        placeholder="号码后 1–4 位" value={input} allowClear onChange={e => {
          const value = e.target.value.replace(/\D/g, '')
          if (!value) selectPhone('')
          else setInput(value)
        }} />
      <Button htmlType="submit" type="primary">筛选</Button>
      {(phone || input || day || issues) && <Button type="text" onClick={() => {
        selectPhone(''); setDay(''); setIssues(false)
      }}>重置</Button>}
      <Button className="log-refresh" icon={<RefreshCw size={15} aria-hidden />} disabled={!slug || loading} onClick={retry}>刷新日志</Button>
    </form>
    {(failed || missing.length > 0) && <PanelMessage type="warning"
      text={failed ? '读取失败' + (data ? '，保留上次结果' : '') : missing.join('、') + ' 暂时无法读取，当前日志不完整'} />}
    <div className="log-meta">
      <span>北京时间 · {page === 1 && isLive ? '每 5 秒刷新' : '自动刷新已暂停'}
        {updatedAt && ' · 更新于 ' + time(new Date(updatedAt).toISOString()).slice(11, 19)}
        {phone && ' · 尾号 ' + phone}</span>
      <label><input type="checkbox" checked={issues} onChange={e => setIssues(e.target.checked)} /> 只看本页异常与跳过（{attention.length}）</label>
    </div>
    <div className="log-console" role="region" tabIndex={0} aria-label="按时间倒序的逐号回执" aria-busy={loading}
      key={[page, phone, day, issues].join(':')}>
      <ol>{visible.map(row => <LogLine key={row.id} row={row} selectPhone={selectPhone} />)}</ol>
      {!visible.length && <p>{!activity ? '请选择活动' : !data ? failed ? '日志暂不可用' : '正在读取本地回执…'
        : issues ? '本页没有匹配的异常或跳过记录' : missing.length ? '可读取的来源中暂无回执' : '暂无匹配的执行日志'}</p>}
    </div>
    <footer>
      <span>本页 {visible.length} 条 · 点击号码可按尾号查全部历史。仅展示实际留存的回执。</span>
      {(page > 1 || data?.hasMore) && <div className="log-actions">
        <Button disabled={page <= 1 || loading} onClick={() => setPage(page - 1)}>上一页</Button>
        <span>第 {page} 页</span>
        <Button disabled={!data?.hasMore || loading} onClick={() => setPage(page + 1)}>下一页</Button>
      </div>}
    </footer>
  </section>
}
