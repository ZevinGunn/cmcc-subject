import { useCallback, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Button, Empty, Input } from 'antd'
import PanelMessage from './PanelMessage'
import { Search } from 'lucide-react'
import { fetchLedger, ledgerActivities, logsHref, planHref, type ActivityPlan, type ActivityRecord } from '../lib/activityLedger'
import { usePanelRead } from '../lib/usePanelRead'
import { verifiedTime } from '../lib/numberDirectory'
import '../ledger.css'

const states: Record<ActivityRecord['state'], string> = {
  done: '已完成', running: '执行中', failed: '失败', skipped: '已跳过', auth: '需授权',
  ineligible: '不符合条件', unknown: '待确认', pending: '等待执行',
}

function planTime(plan: ActivityPlan) {
  const days = plan.days?.map(d => '一二三四五六日'[d - 1]).filter(Boolean)
  const date = plan.date || (days?.length ? '每周' + days.join('、') : '')
  return [date, plan.time].filter(Boolean).join(' ') || '按活动设置'
}

function Row({ item }: { item: ActivityPlan | ActivityRecord }) {
  const plan = 'enabled' in item
  const status = plan ? item.conflict ? '计划重叠' : item.enabled ? '已启用' : '已暂停' : states[item.state] || '待确认'
  const tone = plan ? item.conflict ? 'warning' : item.enabled ? 'done' : '' : item.state
  return <li>
    <div><strong>{item.title}</strong><small>{item.taskKind}</small></div>
    <span>{item.phoneMasked || '按活动设置'}</span>
    <div>{plan ? planTime(item) : item.at ? verifiedTime(item.at) : '原记录未标时间'}
      <small>{plan ? item.summary : item.detail}</small></div>
    <span data-tone={tone}>{status}</span>
    {plan && <Link to={planHref(item)} aria-label={`管理${item.title} ${item.phoneMasked || ''} ${item.taskKind || ''}`}>管理计划</Link>}
    {!plan && <Link to={logsHref(item.slug)} state={{ tail: item.phoneMasked?.slice(-4) }}
      aria-label={`查看${item.title} ${item.phoneMasked || ''} 执行日志`}>执行日志</Link>}
  </li>
}

export default function ActivityLedger() {
  const [params, change] = useSearchParams()
  const slug = ledgerActivities.find(a => a.slug === params.get('slug'))?.slug || ''
  const records = params.get('tab') === 'records'
  const [page, setPage] = useState(1)
  const [filter, setFilter] = useState('')
  const [conflictsOnly, setConflictsOnly] = useState(false)
  const current = records ? page : 1
  // 页面上只保留本次查询的快照，按活动筛选直接请求该活动的完整分页。
  const readPage = useCallback((signal: AbortSignal) => fetchLedger(signal, slug, current), [slug, current])
  const { data, loading, failed, retry } = usePanelRead(readPage, { dependsOnAccounts: true, localOnly: true })
  function select(key: string, value: string) {
    const next = new URLSearchParams(params)
    if (value) next.set(key, value)
    else next.delete(key)
    setPage(1)
    setFilter('')
    setConflictsOnly(false)
    change(next, { replace: true })
  }
  const plans = data?.plans ?? []
  const conflicts = plans.filter(p => p.conflict)
  const rows = (records ? data?.records ?? [] : conflictsOnly ? conflicts : plans)
    .filter(row => [row.phoneMasked, row.title, row.taskKind].join(' ').includes(filter.trim()))
  const missing = data?.unavailable || []
  return <section className="activity-ledger" aria-label="活动计划与记录" aria-busy={loading}>
    <div className="ledger-tools">
      <div className="ledger-tabs">
        <button aria-pressed={!records} onClick={() => select('tab', '')}>定时计划{data && ' · ' + plans.length}</button>
        <button aria-pressed={records} onClick={() => select('tab', 'records')}>执行记录</button>
        <Link className="px-2 py-2" to={logsHref(slug)}>执行日志</Link>
      </div>
      <select value={slug} onChange={e => select('slug', e.target.value)} aria-label="按活动筛选">
        <option value="">全部活动</option>
        {ledgerActivities.map(a => <option key={a.slug} value={a.slug}>{a.label}</option>)}
      </select>
      <Input allowClear prefix={<Search size={15} />} aria-label="筛选本页记录" placeholder="本页号码尾号或任务" value={filter} onChange={e => setFilter(e.target.value)} />
      {!records && (!!conflicts.length || conflictsOnly) && <Button aria-pressed={conflictsOnly}
        onClick={() => setConflictsOnly(!conflictsOnly)}>{conflictsOnly ? '显示全部' : '只看重叠 · ' + conflicts.length}</Button>}
      {(failed || missing.length > 0) && <Button onClick={retry} disabled={loading}>重试</Button>}
    </div>
    {(failed || missing.length > 0) && <PanelMessage type="warning"
      text={failed ? '读取失败' + (data ? '，保留上次结果' : '') : missing.join('、') + ' 暂时无法读取，当前列表不完整'} />}
    {!records && !!conflicts.length && <PanelMessage type="warning"
      text={`有 ${conflicts.length} 项计划可能重复执行，请核对时间和参与号码。原计划未改动。`} />}
    <p>北京时间 · {records ? '本页按时间倒序，未标时间的记录排在最后' : '按号码和任务列出，管理计划将打开对应活动设置'}</p>
    <ul>{rows.map(row => <Row key={row.channel + ':' + row.id} item={row} />)}</ul>
    {data && !failed && !rows.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
      description={filter ? '本页没有匹配项' : missing.length ? '当前已读取的活动中暂无数据' : records ? '暂无执行记录' : '暂无定时计划'} />}
    {records && data && (current > 1 || data.hasMore) && <footer>
      <Button disabled={current <= 1 || loading} onClick={() => setPage(current - 1)}>上一页</Button>
      <span>第 {current} 页</span>
      <Button disabled={!data.hasMore || loading} onClick={() => setPage(current + 1)}>下一页</Button>
    </footer>}
  </section>
}
