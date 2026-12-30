import { Button, DatePicker, Input, Table } from 'antd'
import PanelMessage from '../components/PanelMessage'
import dayjs from 'dayjs'
import { useSearchParams } from 'react-router-dom'
import { usePanelControls } from '../components/PanelProvider'
import { historyRequest, loadTaskHistory, type HistoryQuery, type HistoryResult, type TaskFilter } from '../lib/taskHistory'
import TaskExport from '../components/TaskExport'
import { downloadReport, taskReport } from '../lib/taskReport'
import { useEffect, useState } from 'react'
import { Plus, Search } from 'lucide-react'
import V2StatusBadge from '../components/V2StatusBadge'
import { getTaskStatusDisplay, getTaskTypeLabel } from '../lib/accountHealth'
import { formatBeijingDateTime } from '../lib/format'
import type { V2BatchTask } from '../lib/types'
import './taskLists.css'

type Props = {
  tasks: V2BatchTask[]
  loading: boolean
  error?: string
  onRefresh: () => void
  onCreate: () => void
  onOpen: (task: V2BatchTask) => void
}

const scopeLabels: Record<V2BatchTask['scopeType'] | 'all_accounts', string> = {
  admin_all: '全部账号',
  all_accounts: '全部账号',
  selected_accounts: '选中账号',
  account: '单个账号',
  public_link: '专属链接',
  user: '用户账号',
}

const taskFilters = {
  all: { label: '全部', matches: () => true },
  active: { label: '执行中', matches: (task: V2BatchTask) => !getTaskStatusDisplay(task).isTerminal },
  done: { label: '已结束', matches: (task: V2BatchTask) => getTaskStatusDisplay(task).isTerminal },
  failed: { label: '含失败', matches: (task: V2BatchTask) => task.failedCount > 0 || getTaskStatusDisplay(task).status === 'failed' },
}

function TaskProgress({ task }: { task: V2BatchTask }) {
  const { totalCount, completedCount, successCount, failedCount, skippedCount } = task
  const width = (count: number) => totalCount && count ? `${100 * count / totalCount}%` : '0%'
  return <div className="job-progress">
    <div className="job-counts">
      <strong aria-label={`已完成 ${completedCount} 项，共 ${totalCount} 项`}>{completedCount} / {totalCount}</strong>
      <span>成功 {successCount}</span>
      {failedCount > 0 && <span className="job-failures">失败 {failedCount}</span>}
      {skippedCount > 0 && <span>跳过 {skippedCount}</span>}
    </div>
    <div className="job-progress-track" aria-hidden="true">
      <span style={{ width: width(successCount) }} />
      <span style={{ width: width(failedCount) }} />
      <span style={{ width: width(skippedCount) }} />
    </div>
  </div>
}

function legacyRows(rows: V2BatchTask[], query: HistoryQuery) {
  const keyword = query.q?.toLowerCase()
  if (query.suffix || query.accountId || query.day || query.finishedDay || query.scheduleId || query.before) return []
  return rows.filter(task =>
    (!keyword || (getTaskTypeLabel(task.type) + ' ' + task.id).toLowerCase().includes(keyword)) &&
    taskFilters[query.status].matches(task),
  )
}

export default function V2TasksPage({ tasks, loading, error, onRefresh, onCreate, onOpen }: Props) {
  const [params, setParams] = useSearchParams()
  const status = params.get('status') as TaskFilter
  const filter = Object.prototype.hasOwnProperty.call(taskFilters, status) ? status : 'all'
  const [search, setSearch] = useState('')
  const [keyword, setKeyword] = useState('')
  const [suffix, setSuffix] = useState('')
  const [cursors, setCursors] = useState<string[]>([])
  const [reload, setReload] = useState(0)
  const [result, setResult] = useState<{ path: string; value: HistoryResult }>()
  const [failure, setFailure] = useState('')
  const [fetching, setFetching] = useState(false)
  const { refreshVersion } = usePanelControls()
  const day = params.get('day') || ''
  const finishedDay = params.get('finishedDay') || ''
  const accountId = params.get('accountId') || ''
  const scheduleId = params.get('scheduleId') || ''
  const criteria: HistoryQuery = {
    status: filter, day, finishedDay, accountId, scheduleId,
    q: keyword, suffix: suffix.length === 4 ? suffix : '',
  }
  const path = historyRequest({ ...criteria, before: cursors[cursors.length - 1] })
  const incomplete = suffix.length > 0 && suffix.length < 4
  const changing = keyword !== search.trim() || incomplete
  const page = cursors.length + 1

  function changeParams(changes: Record<string, string>) {
    const next = new URLSearchParams(params)
    for (const [key, value] of Object.entries(changes)) value ? next.set(key, value) : next.delete(key)
    setCursors([])
    setParams(next, { replace: true })
  }
  useEffect(() => {
    if (search.trim() === keyword) return
    const timer = window.setTimeout(() => {
      setKeyword(search.trim())
      setCursors([])
    }, 220)
    return () => window.clearTimeout(timer)
  }, [keyword, search])

  // 摘要的任务、状态或进度变化时更新当前页，后台轮询不重置条件和分页位置。
  const latest = tasks.map(t => [t.id, t.updatedAt, t.status, t.completedCount].join(':')).join(',')
  const [revision, setRevision] = useState(latest)
  useEffect(() => {
    // 持续运行时即使历史查询慢于轮询，也先展示本轮结果再合并后续刷新。
    if (!fetching && !changing) setRevision(latest)
  }, [fetching, changing, latest])
  useEffect(() => {
    if (changing) return
    const controller = new AbortController()
    const { signal } = controller
    setFailure('')
    setFetching(true)
    const timer = window.setTimeout(() => {
      controller.abort()
      setFailure('任务查询超时，请重试')
      setFetching(false)
    }, 15000)
    loadTaskHistory(path, signal).then(value => {
      if (!signal.aborted) setResult({ path, value })
    }).catch(() => {
      if (!signal.aborted) setFailure('历史记录读取失败，请重试')
    }).finally(() => {
      window.clearTimeout(timer)
      if (!signal.aborted) setFetching(false)
    })
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [path, revision, reload, refreshVersion, changing])

  const legacy = !!result && !result.value.history
  const current = result?.path === path ? result.value : undefined
  const summary = current?.history
  const visible = summary ? current.tasks : legacy ? legacyRows(result.value.tasks, criteria) : []
  const completed = summary?.completed ?? visible.reduce((sum, task) => sum + task.completedCount, 0)
  const success = summary?.success ?? visible.reduce((sum, task) => sum + task.successCount, 0)
  const initialLoad = !current && !legacy && !failure && !incomplete
  const unavailable = !!failure && !current
  const exportable = !!visible.length && !failure && !changing && !fetching
  const locked = !summary || fetching || changing || !!failure
  const hasFilters = search || suffix || day || finishedDay || accountId || scheduleId || filter !== 'all'
  const empty = incomplete ? '请输满手机号后四位' : initialLoad || changing || unavailable ? () => null
    : hasFilters || summary?.counts.all ? '没有符合条件的任务' : '暂无任务记录'

  return <div className="panel-page-stack">
    <PanelMessage type="error" text={failure || error} />
    <section className="panel-surface job-list job-history" aria-busy={initialLoad || fetching || (changing && !incomplete)} aria-labelledby="task-queue">
      <header className="job-toolbar">
        <h2 id="task-queue">执行队列</h2>
        <span className="job-summary" aria-live="polite">
          {failure && current && <small>上次读取结果 · </small>}
          {legacy && <small>仅最近记录 · </small>}
          <span>{initialLoad || changing || incomplete ? '—' : unavailable ? '任务记录暂不可用'
            : `已完成 ${completed} 个账号项 · 成功率 ${completed ? Math.round(success / completed * 100) + '%' : '—'}`}</span>
        </span>
        <Button type="primary" icon={<Plus size={16} />} disabled={initialLoad || unavailable} onClick={onCreate}>新建任务</Button>
        <div role="group" aria-label="筛选任务状态" className="job-filters">
          {(Object.keys(taskFilters) as TaskFilter[]).map(key =>
            <button type="button" key={key} aria-pressed={filter === key}
              onClick={() => changeParams({ status: key === 'all' ? '' : key })}>
              {taskFilters[key].label}
              <span>{summary?.counts[key] ?? '—'}</span>
            </button>,
          )}
        </div>
        <Input allowClear prefix={<Search size={15} aria-hidden="true" />} maxLength={80}
          aria-label="搜索任务名称或编号" placeholder="搜索任务、批次或计划" value={search}
          onChange={event => setSearch(event.target.value)} />
      </header>
      <div className="history-controls">
        {(error || failure) && <Button size="small" loading={loading || fetching} onClick={() => { setReload(n => n + 1); onRefresh() }}>重试</Button>}
        <DatePicker placeholder={finishedDay ? '结束日期（北京）' : '创建日期（北京）'}
          aria-label={finishedDay ? '结束日期（北京）' : '创建日期（北京）'} inputReadOnly
          value={(finishedDay || day) && dayjs(finishedDay || day).isValid() ? dayjs(finishedDay || day) : null}
          onChange={date => changeParams({ [finishedDay ? 'finishedDay' : 'day']: date?.format('YYYY-MM-DD') || '' })} />
        <Input value={suffix} inputMode="numeric" maxLength={4} allowClear placeholder="手机号后四位"
          aria-label="手机号后四位" onChange={e => { setSuffix(e.target.value.replace(/\D/g, '')); setCursors([]) }} />
        {(accountId || scheduleId || finishedDay) && <span className="panel-muted">
          {[accountId && '指定账号', scheduleId && '指定计划', finishedDay && '按结束日'].filter(Boolean).join(' · ')}
        </span>}
        {hasFilters && <Button onClick={() => {
          setSearch(''); setKeyword(''); setSuffix(''); setCursors([]); setParams({}, { replace: true })
        }}>重置筛选</Button>}
        <Button disabled={!exportable} onClick={() => downloadReport(
          new Blob([taskReport(visible)], { type: 'text/csv;charset=utf-8' }), '本页执行摘要',
        )}>导出本页摘要</Button>
        <TaskExport key={path} query={criteria} count={summary?.counts[filter] || 0} disabled={!exportable} />
      </div>
      <Table<V2BatchTask> className="job-table job-runs" size="small" rowKey="id"
        dataSource={incomplete ? [] : visible}
        pagination={false}
        locale={{ emptyText: empty }}
        columns={[
          { title: '任务 / 创建时间（北京）', key: 'type', className: 'job-title', render: (_, task) =>
            <><strong>{getTaskTypeLabel(task.type) || '其他任务'}</strong>
              <div className="panel-muted">{formatBeijingDateTime(task.createdAt)} · {task.source === 'scheduled' ? '计划' : task.source === 'manual' ? '手动' : '其他'}</div>
              <small className="panel-muted" title={task.id}>批次 {task.id.slice(0, 8)}</small></> },
          { title: '状态', key: 'state', className: 'job-state', render: (_, task) =>
            <V2StatusBadge {...getTaskStatusDisplay(task)} /> },
          { title: '执行进度', key: 'progress', className: 'job-primary', render: (_, task) => <TaskProgress task={task} /> },
          { title: '范围', key: 'scope', className: 'job-secondary', render: (_, task) => scopeLabels[task.scopeType] || '—' },
          { title: '操作', key: 'action', className: 'job-actions', render: (_, task) =>
            <Button type="link" onClick={() => onOpen(task)}>查看详情</Button> },
        ]} />
      {(page > 1 || summary?.next) && <nav aria-label="执行记录分页" className="history-pages">
        <Button disabled={page <= 1 || fetching} onClick={() => setCursors(stack => stack.slice(0, -1))}>上一页</Button>
        <span>第 {page} 页{summary && ' · 共 ' + summary.counts[filter] + ' 批'}</span>
        <Button disabled={locked || !summary?.next}
          onClick={() => { if (summary?.next) setCursors(stack => [...stack, summary.next]) }}>下一页</Button>
      </nav>}
    </section>
  </div>
}
