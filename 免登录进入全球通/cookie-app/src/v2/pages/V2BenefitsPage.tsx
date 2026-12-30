import { ArrowRight, Workflow } from 'lucide-react'
import { Button, Progress } from 'antd'
import PanelMessage from '../components/PanelMessage'
import { Link } from 'react-router-dom'
import { globalSignStatus, useBeijingDay } from '../lib/accountActivity'
import { formatRelativeTime } from '../lib/format'
import { readPool } from '../lib/numberDirectory'
import { nextTime, useAgenda } from '../lib/panelAgenda'
import type { Plan } from '../lib/panelDates'
import type { V2Account, V2TaskType } from '../lib/types'
import { usePanelRead } from '../lib/usePanelRead'

const beijing = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
function dayKey(value?: string) {
  const timestamp = Date.parse(value ?? '')
  return Number.isFinite(timestamp) ? beijing.format(timestamp) : ''
}
function latest(dates: (string | undefined)[]) {
  return dates.reduce<string | undefined>((last, date) =>
    date && Number.isFinite(Date.parse(date)) && (!last || Date.parse(date) > Date.parse(last)) ? date : last, undefined)
}

// 同一活动可能有多个计划，概览只列出下一次实际执行的计划。
function upcoming(plans: Plan[], now: number) {
  const nearest = new Map<string, { at: string; name: string; activity: string }>()
  for (const plan of plans) {
    const at = nextTime(plan, now)
    if (!at) continue
    const key = plan.href.split('?')[0]
    const current = nearest.get(key)
    if (current && current.at <= at) continue
    const activity = plan.source === '共享活动' ? plan.name : plan.source
    nearest.set(key, { at, activity, name: plan.name })
  }
  return [...nearest.values()].sort((a, b) => a.at.localeCompare(b.at))
}

type Props = {
  accounts: V2Account[]
  loading?: boolean
  error?: string
  onStartTask: (type: V2TaskType, accountIds: string[]) => void
}

export default function V2BenefitsPage({ accounts, loading, error, onStartTask }: Props) {
  const today = useBeijingDay()
  const pool = usePanelRead(readPool, { dependsOnAccounts: true })
  const agenda = useAgenda([])
  const next = upcoming(agenda.plans, Date.now())
  const directory = pool.data
  const confirmed = directory && !pool.failed && !directory.unavailable?.length && directory.day === today
  const daily = [
    { label: '签到有礼', count: directory?.numbers.filter(n => n.checkinToday === 'signed').length },
    { label: '灵犀福利官', count: directory?.numbers.filter(n => n.welfareToday === 'completed').length },
  ]
  const usable = accounts.filter(account => account.health.status !== 'disabled')
  const signed = usable.filter(account => globalSignStatus(account.raw).state === 'signed')
  const synced = usable.filter(account => dayKey(account.raw?.xdrReceiveUpdatedAt) === today)
  const authorized = usable.filter(account => account.credentialHealth.qqt === 'available')
  const rows = [
    { label: '今日已签到', count: signed.length, latest: latest(signed.map(a => a.raw?.qqtSignUpdatedAt)), task: 'refresh_and_sign' as const, action: '执行签到' },
    { label: '星动日权益', count: synced.length, latest: latest(synced.map(a => a.raw?.xdrReceiveUpdatedAt)), task: 'query_info' as const, action: '同步权益' },
    { label: '全球通授权', count: authorized.length, latest: latest(authorized.map(a => a.raw?.qqtAccessTokenCheckedAt)), task: 'query_info' as const, action: '刷新授权' },
  ]
  const complete = authorized.filter(a => globalSignStatus(a.raw).state === 'signed' && dayKey(a.raw?.xdrReceiveUpdatedAt) === today).length
  const missing = !accounts.length && (!!error || !!loading)
  const cannotStart = !!loading || !!error || !usable.length
  const pendingPlans = agenda.errors.length ? agenda.errors.join('、') + '计划待核对' : ''

  return <div className="catalog">
    <PanelMessage type={error ? 'error' : 'warning'} text={[error, pendingPlans].filter(Boolean).join('。')} />
    <section className="panel-surface catalog-daily" aria-label="今日进度" aria-busy={pool.loading}>
      <header>
        <div>
          <h2>今日进度</h2>
          <p>活动授权{pool.updatedAt && ' · 北京时间 ' + new Date(pool.updatedAt).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) + ' 读取'}</p>
        </div>
        <Button type="primary" disabled={cannotStart} icon={<Workflow size={16} />} onClick={() => onStartTask('cmcc_auto_checkin', [])}>移动活动自动化</Button>
      </header>
      <div className="catalog-daily-rows">
        {daily.map(({ label, count }) => <div key={label} role="group" aria-label={label}>
          <div className="catalog-numbers">
            <strong>{label}</strong>
            <span>{confirmed ? '今日完成 ' + count + ' / ' + directory.numbers.length : directory || pool.failed ? '今日待核对' : '—'}</span>
          </div>
          {confirmed && !!directory.numbers.length && <Progress aria-label={label + '完成进度'}
            percent={Math.round((count ?? 0) / directory.numbers.length * 100)} showInfo={false} size="small" />}
        </div>)}
      </div>
    </section>

    <div className="catalog-columns">
      <section className="panel-surface catalog-agenda" aria-label="下次执行" aria-busy={agenda.loading}>
        <header><h2>下次执行</h2><small>北京时间</small></header>
        <ul>{next.map(({ at, name, activity }) => <li key={activity}>
          <div><strong>{activity}</strong>{name && name !== activity && <small>{name}</small>}</div>
          <time dateTime={at.replace(' ', 'T') + '+08:00'}>{at.slice(0, 4) === today.slice(0, 4) ? at.slice(5) : at}</time>
        </li>)}</ul>
        {!next.length && !agenda.loading && !agenda.errors.length && <p>暂无待执行的活动计划</p>}
      </section>

      <section className="panel-surface catalog-progress" aria-label="全球通同步" aria-busy={loading}>
        <header><h2>全球通同步</h2><Link to="/v2/benefits/global-telecom">全球通查询<ArrowRight size={14} /></Link></header>
        {!missing && <p>{`业务账号 ${usable.length} 个 · 已签到并同步权益 ${complete} 个 · 待核对 ${usable.length - complete} 个`}</p>}
        {rows.map(row => <div className="catalog-global-row" key={row.label}>
          <div><strong>{row.label}</strong> {missing ? '—' : row.count + ' / ' + usable.length}
            <small>最近更新 {missing ? '—' : formatRelativeTime(row.latest)}</small>
          </div>
          <Button size="small" disabled={cannotStart} onClick={() => onStartTask(row.task, [])}>{row.action}</Button>
          {!missing && !!usable.length && <Progress aria-label={row.label + '进度'} percent={Math.round(row.count / usable.length * 100)} showInfo={false} size="small" />}
        </div>)}
      </section>
    </div>
  </div>
}
