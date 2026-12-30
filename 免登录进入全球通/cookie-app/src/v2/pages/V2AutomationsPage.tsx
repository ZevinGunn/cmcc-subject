import PanelMessage from '../components/PanelMessage'
import { Alert, Button, Input, Switch, Table } from 'antd'
import { lazy, useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { updateTaskSchedule } from '../lib/api'
import { dailyScheduleNext } from '../lib/dailySchedule'
import { pollWhileVisible } from '../lib/panelRequests'
import DeferredOverlay from '../components/DeferredOverlay'
import { Plus, Search, Trash2 } from 'lucide-react'
import { formatBeijingDateTime } from '../lib/format'
import type { V2Schedule, UpdateTaskScheduleInput } from '../lib/types'
import { getTaskTypeLabel } from '../lib/accountHealth'
import './taskLists.css'

const ScheduleDialog = lazy(() => import('../components/V2ScheduleDialog'))

type Props = {
  schedules: V2Schedule[]
  loading: boolean
  error?: string
  onRefresh: () => void
  onToggle: (schedule: V2Schedule, enabled: boolean) => void | Promise<void>
  onDelete: (schedule: V2Schedule) => void
  onCreate: () => void
}

const scheduleFilters = {
  all: { label: '全部', matches: () => true },
  enabled: { label: '已启用', matches: (schedule: V2Schedule) => schedule.enabled },
  paused: { label: '已暂停', matches: (schedule: V2Schedule) => !schedule.enabled },
}

export default function V2AutomationsPage({ schedules, loading, error, onRefresh, onToggle, onDelete, onCreate }: Props) {
  const [params, setParams] = useSearchParams()
  const scheduleId = params.get('scheduleId')
  const [editing, setEditing] = useState<V2Schedule>()
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [saved, setSaved] = useState(false)
  const [now, setNow] = useState(Date.now)
  useEffect(() => pollWhileVisible(() => setNow(Date.now()), 15000), [])
  const [pending, setPending] = useState<string[]>([])
  const [filter, setFilter] = useState<keyof typeof scheduleFilters>('all')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const keyword = search.trim().toLowerCase()
  const scoped = scheduleId ? schedules.filter(schedule => schedule.id === scheduleId) : schedules
  const matching = keyword ? scoped.filter(schedule =>
    `${schedule.name} ${getTaskTypeLabel(schedule.action)} ${schedule.times.join(' ')}`.toLowerCase().includes(keyword),
  ) : scoped
  const visible = matching.filter(scheduleFilters[filter].matches)
  const initialLoad = loading && !schedules.length
  const unavailable = error && !schedules.length

  async function save(input: UpdateTaskScheduleInput) {
    if (!editing || saving) return
    setSaving(true)
    setSaveError('')
    try {
      const updated = await updateTaskSchedule(editing.id, input)
      if (updated.id !== editing.id) throw new Error('未能核对保存结果，请刷新后确认')
      setEditing(undefined)
      setSaved(true)
      onRefresh()
    } catch (reason) {
      setSaveError(reason instanceof Error ? reason.message : '计划保存失败，请重试')
    } finally {
      setSaving(false)
    }
  }

  async function toggle(schedule: V2Schedule, next: boolean) {
    if (pending.includes(schedule.id)) return
    setPending(ids => [...ids, schedule.id])
    try {
      await onToggle(schedule, next)
    } finally {
      setPending(ids => ids.filter(id => id !== schedule.id))
    }
  }

  return <div className="panel-page-stack">
    {saved && <PanelMessage type="success" text="计划已保存" />}
    {scheduleId && <Alert type="info" title="仅显示所选计划"
      action={<Button size="small" onClick={() => { setParams({}, { replace: true }); setPage(1) }}>全部计划</Button>} />}
    {error && <><PanelMessage type="error" text={error} />
      <Button size="small" loading={loading} onClick={onRefresh}>重新加载</Button></>}
    <section className="panel-surface job-list job-automations" aria-busy={loading} aria-labelledby="schedule-list">
      <header className="job-toolbar">
        <h2 id="schedule-list">执行安排</h2>
        <span className="job-summary">
          {unavailable ? '计划暂不可用' : '每日执行 · 默认北京时间'}
        </span>
        <Button type="primary" disabled={loading || !!error} onClick={onCreate} icon={<Plus size={16} />}>新建计划</Button>
        <div role="group" aria-label="筛选计划状态" className="job-filters">
          {(Object.keys(scheduleFilters) as (keyof typeof scheduleFilters)[]).map(key =>
            <button type="button" key={key} aria-pressed={filter === key}
              onClick={() => { setFilter(key); setPage(1) }}>
              {scheduleFilters[key].label}
              <span>{initialLoad || unavailable ? '—' : matching.filter(scheduleFilters[key].matches).length}</span>
            </button>,
          )}
        </div>
        <Input allowClear prefix={<Search size={15} aria-hidden="true" />}
          aria-label="搜索计划、任务或时间" placeholder="搜索计划、任务或时间" value={search}
          onChange={event => { setSearch(event.target.value); setPage(1) }} />
      </header>
      <Table<V2Schedule> className="job-table job-schedules" rowKey="id" size="small"
        dataSource={visible}
        pagination={{ current: Math.min(page, Math.max(1, Math.ceil(visible.length / 15))), onChange: setPage, pageSize: 15, hideOnSinglePage: true, showSizeChanger: false, simple: { readOnly: true } }}
        locale={{ emptyText: initialLoad || unavailable ? () => null : schedules.length ? '没有符合条件的计划' : '尚未创建自动化计划' }}
        columns={[
          { title: '计划 / 任务', key: 'name', className: 'job-title', render: (_, schedule) =>
            <><strong>{schedule.name}</strong><div className="panel-muted">{getTaskTypeLabel(schedule.action)}</div></> },
          { title: '状态', key: 'state', className: 'job-state', render: (_, schedule) =>
            <Switch disabled={loading || !!error} checked={schedule.enabled} loading={pending.includes(schedule.id)}
              aria-label={`${schedule.enabled ? '暂停' : '启用'}计划 ${schedule.name}`}
              checkedChildren="启用" unCheckedChildren="暂停" onChange={next => void toggle(schedule, next)} /> },
          { title: '执行时间', key: 'times', className: 'job-primary', render: (_, schedule) =>
            <><span className="job-mobile-label">执行时间</span>
              {schedule.times.join('、') || '未配置'}
              {schedule.timezone && schedule.timezone !== 'Asia/Shanghai' && <span className="panel-muted"> · {schedule.timezone}</span>}
              <div className="panel-muted">{schedule.enabled ? '下次（北京）' + (dailyScheduleNext(schedule, now) || '待核对') : '暂停期间不执行'}</div></> },
          { title: '最近触发（北京）', key: 'last', className: 'job-secondary', render: (_, schedule) =>
            <><span className="job-mobile-label">最近触发</span>{formatBeijingDateTime(schedule.lastTriggeredAt)}</> },
          { title: '操作', key: 'action', className: 'job-actions', render: (_, schedule) =>
            <div className="schedule-actions">
              <Button type="link" aria-label={`编辑计划 ${schedule.name}`} disabled={loading || !!error || pending.includes(schedule.id)}
                onClick={() => { setEditing(schedule); setSaveError(''); setSaved(false) }}>编辑</Button>
              <Link to={'/v2/tasks?scheduleId=' + encodeURIComponent(schedule.id)} aria-label={`查看计划记录 ${schedule.name}`}>记录</Link>
              <Button type="text" danger icon={<Trash2 size={16} />} aria-label={`删除计划 ${schedule.name}`}
                disabled={loading || !!error || pending.includes(schedule.id)} onClick={() => onDelete(schedule)} />
            </div> },
        ]} />
    </section>
    <DeferredOverlay open={!!editing} onClose={() => setEditing(undefined)}>
      <ScheduleDialog editing={editing} open={!!editing} loading={saving} error={saveError}
        onClose={() => setEditing(undefined)} onSubmit={input => void save(input)} />
    </DeferredOverlay>
  </div>
}
