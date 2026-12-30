import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Button, Input, Empty } from 'antd'
import PanelMessage from '../components/PanelMessage'
import { commands, moduleJson, readToday, recharge, readNotices } from '../lib/panelAgenda'
import { usePanelRead } from '../lib/usePanelRead'
import { readPool } from '../lib/numberDirectory'
import { formatBeijingDateTime } from '../lib/format'
import { Download } from 'lucide-react'

type Batch = {
  id: string
  name: string
  mode: string
  state: string
  start_at: string
  account_count: number
  submissions: number
  notified?: boolean
}
export const readRechargeRecords = (signal: AbortSignal) => moduleJson<{ items: Batch[] }>(recharge + '/runs', signal)
type Entry = { at: string; title: string; detail: string; label: string; link: string; id: string }
const activityNames = ['全部', '灵犀口令', '签到有礼', '福利官', '充值日', '通知']
const checkins = (signal: AbortSignal) =>
  moduleJson<{ accounts: { id: string; phone_masked: string; history: { time: string; message: string }[] }[] }>(
    '/api/modules/cmcc-1/api/checkin/summary?latest=1',
    signal,
  )
function exportEvents(rows: Entry[]) {
  const csv = [
    ['北京时间', '来源', '活动或号码', '结果'],
    ...rows.map((e) => [formatBeijingDateTime(e.at), e.label, e.title, e.detail]),
  ]
    .map((row) =>
      row
        .map(
          (v) =>
            '"' +
            String(v)
              .replace(/1\d{10}/g, (n) => n.slice(0, 3) + '****' + n.slice(-4))
              .replace(/^\s*[=+@-]/, "'$&")
              .replace(/"/g, '""') +
            '"',
        )
        .join(','),
    )
    .join('\r\n')
  const file = URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }))
  const anchor = document.createElement('a')
  anchor.href = file
  anchor.download = '活动记录.csv'
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(file), 1000)
}
export default function ActivityRecords() {
  const [filter, pick] = useState('全部'),
    [search, setSearch] = useState(''),
    [limit, more] = useState(20)
  const wed = usePanelRead(readRechargeRecords),
    cmd = usePanelRead(readToday),
    check = usePanelRead(checkins, { dependsOnAccounts: true }),
    pool = usePanelRead(readPool, { dependsOnAccounts: true }),
    notices = usePanelRead(readNotices)
  const status = [cmd, check, pool, wed, notices]
  const sources = status.filter((_, i) => filter === '全部' || filter === activityNames[i + 1])
  const busy = sources.some((s) => !s.data && !s.failed)
  const partial = !!pool.data?.unavailable?.length
  const ready = !busy && !sources.some((s) => s.failed) && !(partial && sources.includes(pool))
  const bad = status.flatMap((r, i) => (r.failed ? [activityNames[i + 1]] : []))
  const retryPool = partial && sources.includes(pool) && !pool.failed
  const warning = [
    bad.length ? bad.join('、') + ' 刷新失败，其他记录不受影响' : '',
    retryPool ? '福利官记录不完整' : '',
  ].filter(Boolean).join('。')
  const entries: Entry[] = [
    ...(cmd.data?.runs ?? []).map((r) => ({
      at: r.scheduledAt,
      label: '灵犀口令',
      title: r.title,
      id: r.id,
      detail: '已结束 ' + r.completedCount + ' / ' + r.accountCount + ' · 执行完成 ' + r.successCount,
      link: commands + '?tab=records&planId=' + encodeURIComponent(r.planId || 'weekly'),
    })),
    ...(wed.data?.items ?? []).map((r) => ({
      at: r.start_at,
      label: '充值日',
      id: r.id,
      title: r.name + (r.mode === 'test' ? ' · 测试' : ''),
      detail:
        r.account_count + ' 个账号 · 提交 ' + r.submissions + ' 次 · ' + (r.notified ? '已提交通知' : '通知待核对'),
      link: '/v2/activities/recharge?tab=tasks',
    })),
    ...(check.data?.accounts ?? []).flatMap((r) =>
      r.history.map((e) => ({
        at: e.time,
        label: '签到有礼',
        title: r.phone_masked,
        id: r.id,
        detail: e.message,
        link: '/v2/activities/checkin?account=' + encodeURIComponent(r.id),
      })),
    ),
    ...(pool.data?.numbers ?? []).flatMap((n) =>
      (n.activities ?? [])
        .filter((a) => a.name === '灵犀福利官')
        .map((a) => ({
          at: a.at,
          label: '福利官',
          id: n.id,
          title: n.phoneMasked,
          detail: ['completed', 'already_done'].includes(a.state)
            ? '已完成'
            : a.state === 'failed'
              ? '未完成'
              : '待确认',
          link: '/v2/modules/accounts?number=' + encodeURIComponent(n.id),
        })),
    ),
    ...(notices.data?.notifications ?? []).map((n) => ({
      at: n.updatedAt,
      label: '通知',
      id: n.id,
      title: n.title,
      detail: n.state === 'submitted' ? '平台已受理' : n.state === 'failed' ? '提交失败' : '待确认',
      link: '/v2/notifications',
    })),
  ]
    .filter((e) => (filter === '全部' || e.label === filter) && [e.title, e.detail].join(' ').includes(search.trim()))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  return (
    <section className="panel-surface hub-box" aria-busy={busy}>
      <header>
        <h2>近期活动时间线</h2>
        <Link to="/v2/workspace/activities?tab=records">查看各活动执行记录</Link>
        <Button disabled={!ready || !entries.length} icon={<Download size={14} />} onClick={() => exportEvents(entries)}>
          导出筛选结果
        </Button>
      </header>
      <p>
        展示今日最近 10 个口令批次、最近 25 个充值批次、各号码最新签到和福利官记录，以及最近 10
        条口令通知。点击记录进入对应模块。
      </p>
      <PanelMessage type="warning" text={warning} />
      <div className="hub-controls">
        {warning && <Button onClick={() => {
          for (const source of status) if (source.failed) source.retry()
          if (retryPool) pool.retry()
        }}>重试</Button>}
        {activityNames.map((k) => (
          <Button
            key={k}
            type={filter === k ? 'primary' : 'default'}
            onClick={() => {
              pick(k)
              more(20)
            }}
          >
            {k}
          </Button>
        ))}
        <Input
          allowClear
          placeholder="筛选号码或结果"
          aria-label="筛选近期活动"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value)
            more(20)
          }}
        />
      </div>
      {!entries.length && ready && <Empty description="暂无符合条件的记录" />}
      {entries.slice(0, limit).map((e) => (
        <Link className="hub-notice" key={e.label + '-' + e.id} to={e.link}>
          <div>
            <b>{e.title}</b>
            <small>
              {e.label} · {formatBeijingDateTime(e.at)}
            </small>
          </div>
          <span>{e.detail} ›</span>
        </Link>
      ))}
      {entries.length > limit && <Button onClick={() => more(limit + 20)}>查看更多</Button>}
    </section>
  )
}
