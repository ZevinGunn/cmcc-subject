import { useEffect, useState } from 'react'
import { Button, Input, Segmented, Select, Table, Tag } from 'antd'
import PanelMessage from '../components/PanelMessage'
import { loadAccessLogs } from '../lib/api'
import type { AccessActorType, AccessLog, V2BatchTask } from '../lib/types'
import { formatBeijingDateTime } from '../lib/format'
import { getTaskStatusDisplay, getTaskTypeLabel } from '../lib/accountHealth'
import V2StatusBadge from '../components/V2StatusBadge'
import { usePanelControls } from '../components/PanelProvider'
const actorTypeLabel = (type: AccessActorType) => type === 'admin' ? '管理员' : type === 'user' ? '用户' : '未登录访客'
type Props = {
  tasks: V2BatchTask[]
  taskLoading?: boolean
  taskError?: string
  onOpenTask: (task: V2BatchTask) => void
}

export default function V2AuditPage({ tasks, taskLoading = false, taskError, onOpenTask }: Props) {
  const { refreshVersion, refresh } = usePanelControls()
  const [view, setView] = useState<'access' | 'tasks'>('access')
  const [logs, setLogs] = useState<AccessLog[]>([])
  const [features, setFeatures] = useState<string[]>([])
  const [page, setPage] = useState(1), [total, setTotal] = useState(0)
  const [actorType, setActorType] = useState<AccessActorType | ''>('')
  const [feature, setFeature] = useState('')
  const [result, setResult] = useState<'all' | 'success' | 'failed'>('all')
  const [searchInput, setSearchInput] = useState(''), [search, setSearch] = useState('')
  const [loading, setLoading] = useState(true), [error, setError] = useState('')
  useEffect(() => {
    if (view !== 'access') return
    let active = true
    setLoading(true)
    setError('')
    void loadAccessLogs({
      page, limit: 50, actorType: actorType || undefined, feature: feature || undefined,
      success: result === 'all' ? undefined : result === 'success', search: search || undefined,
    }).then(data => {
      if (!active) return
      setLogs(data.logs)
      setFeatures(data.features)
      setTotal(data.total)
    }).catch(reason => {
      if (active) setError(reason instanceof Error ? reason.message : '访问日志加载失败')
    }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [actorType, feature, page, result, search, view, refreshVersion])
  const access = view === 'access'
  const busy = access ? loading : taskLoading
  const failure = access ? error : taskError
  const hasRows = (access ? logs : tasks).length > 0
  const status = busy ? (hasRows ? '刷新中，当前显示上次结果。' : '正在读取…') : ''
  const progress = status && <span role="status" className="panel-muted">{status}</span>
  return <div className="panel-page-stack">
    <h2 className="sr-only">{view === 'access' ? '访问日志列表' : '任务事件列表'}</h2>
    <Segmented<'access' | 'tasks'> value={view} onChange={setView} options={[{ value: 'access', label: '访问日志' }, { value: 'tasks', label: '任务事件' }]} />
    {access && <div className="panel-audit-filters">
      <Input.Search aria-label="搜索日志" placeholder="用户、功能、路径或 IP" value={searchInput} onChange={event => setSearchInput(event.target.value)} onSearch={() => { setPage(1); setSearch(searchInput.trim()) }} allowClear />
      <Select aria-label="访问者类型" value={actorType} onChange={next => { setPage(1); setActorType(next) }} options={[{ value: '', label: '全部访问者' }, { value: 'admin', label: '管理员' }, { value: 'user', label: '用户' }, { value: 'anonymous', label: '未登录访客' }]} />
      <Select aria-label="日志功能" value={feature} onChange={next => { setPage(1); setFeature(next) }} options={[{ value: '', label: '全部功能' }, ...features.map(value => ({ value, label: value }))]} />
      <Select aria-label="日志结果" value={result} onChange={next => { setPage(1); setResult(next) }} options={[{ value: 'all', label: '全部结果' }, { value: 'success', label: '成功' }, { value: 'failed', label: '失败' }]} />
    </div>}
    <PanelMessage type="error" text={failure} />
    {failure ? <div className="hub-controls">
      {hasRows && <span className="panel-muted">已保留上次读取的结果。</span>}
      <Button size="small" disabled={busy} onClick={refresh}>重试</Button>
    </div> : hasRows && progress}
    <section className="panel-surface" aria-busy={busy}>
      {access ? <Table<AccessLog> size="small" rowKey="id" dataSource={logs} scroll={{ x: 900 }}
        pagination={logs.length ? { current: page, total, pageSize: 50, showSizeChanger: false, onChange: setPage, showTotal: count => `共 ${count} 条` } : false}
        locale={{ emptyText: failure ? <></> : progress || '暂无符合条件的访问日志' }} columns={[
          { title: '访问时间', key: 'time', width: 145, render: (_, log) => formatBeijingDateTime(log.createdAt) },
          { title: '访问者', key: 'actor', width: 130, render: (_, log) => <div>{log.actorName || actorTypeLabel(log.actorType)}<div className="panel-muted">{actorTypeLabel(log.actorType)}</div></div> },
          { title: '功能', dataIndex: 'feature', width: 140 },
          { title: '行为', key: 'action', render: (_, log) => <div>{log.action}<div className="panel-muted">{log.method} {log.path}</div><div className="panel-muted">{log.ipAddress || '未记录 IP'}</div></div> },
          { title: '结果', key: 'result', width: 85, render: (_, log) => <Tag color={log.success ? 'success' : 'error'}>{log.statusCode}</Tag> },
          { title: '耗时', key: 'duration', width: 90, render: (_, log) => `${Math.round(log.durationMs)} ms` },
      ]} /> : <Table<V2BatchTask> rowKey="id" size="small" dataSource={tasks} scroll={{ x: 650 }}
        pagination={{ pageSize: 15, hideOnSinglePage: true }}
        locale={{ emptyText: failure ? <></> : progress || '当前没有可读取的任务事件' }} columns={[
          { title: '活动任务事件', key: 'task', render: (_, task) => getTaskTypeLabel(task.type) },
          { title: '更新时间', key: 'time', render: (_, task) => formatBeijingDateTime(task.updatedAt) },
          { title: '进度', key: 'progress', render: (_, task) => `${task.completedCount}/${task.totalCount}` },
          { title: '状态', key: 'status', render: (_, task) => <V2StatusBadge {...getTaskStatusDisplay(task)} /> },
          { title: '操作', key: 'action', render: (_, task) => <Button type="link" onClick={() => onOpenTask(task)}>查看详情</Button> },
      ]} />}
    </section>
  </div>
}
