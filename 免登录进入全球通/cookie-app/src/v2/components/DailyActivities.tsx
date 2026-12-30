import { useState } from 'react'
import { Button } from 'antd'
import PanelMessage from './PanelMessage'
import { ArrowUpRight } from 'lucide-react'
import { Link } from 'react-router-dom'
import { readPool, type PoolNumber } from '../lib/numberDirectory'
import { usePanelRead } from '../lib/usePanelRead'
import { bjDay, commands, forDay, nextTime, readNotices, readToday, useAgenda } from '../lib/panelAgenda'
import type { V2Schedule } from '../lib/types'
import { NoticeItem } from '../pages/NotificationCenter'
import { formatBeijingDateTime } from '../lib/format'

const sources = ['签到有礼', '灵犀福利官', '灵犀口令']
const paths = ['/v2/activities/checkin', '/v2/modules/lingxi-welfare', commands]
function reason(n: PoolNumber, index: number, sameDay: boolean) {
  if (!sameDay) return '今日待核对'
  if (index === 0 && n.checkinToday === 'signed') return ''
  if (index === 1 && n.welfareToday === 'completed') return ''
  if (!n.sources.some((s) => s.kind === 'module') && !n.checkinToday && !n.welfareToday) return '未关联共享模块'
  if (index === 1 && n.welfareToday === 'failed') return '打卡失败'
  if (index === 0 && n.checkinToday === 'unsigned') return '今日未签到'
  if (n.health === 'login_required') return '登录需核对'
  if (index === 1 && n.welfareSelected === false) return '尚未选择参与'
  return '今日待确认'
}

export function DailyActivities({ schedules, error, scheduleLoading }: { schedules: V2Schedule[]; error?: string; scheduleLoading?: boolean }) {
  const pool = usePanelRead(readPool, { dependsOnAccounts: true })
  const { data: runs, failed: runFailed, updatedAt: runTime } = usePanelRead(readToday)
  const notices = usePanelRead(readNotices)
  const { plans, errors, loading } = useAgenda(schedules)
  const [selected, setSelected] = useState(0)
  const [all, setAll] = useState(false)
  const [limit, setLimit] = useState(6)
  const now = Date.now(),
    day = bjDay(now)
  const rows = pool.data?.numbers ?? []
  const checked = selected === 2 ? runTime : pool.updatedAt
  const sameDay = pool.data?.day === day
  const batches = (runs?.runs ?? []).filter((run) => bjDay(Date.parse(run.scheduledAt) || 0) === day)
  const latest = batches[0]
  const results = [0, 1].map((i) => rows.map((n) => ({ n, reason: reason(n, i, sameDay) })))
  const check = results[selected] ?? []
  const needs = check.filter((row) => row.reason)
  const list = all ? check : needs
  const next = plans
    .map((p) => nextTime(p, now))
    .filter(Boolean)
    .sort()[0]
  const partial = pool.failed || !!pool.data?.unavailable?.length
  const poolReady = !!pool.data && !partial
  const poolBusy = !pool.data && !pool.failed
  const runsBusy = !runs && !runFailed
  const today = forDay(plans, day).filter((p) => p.enabled)
  const missing = [...errors, error && '通用计划'].filter(Boolean)
  const agendaBusy = loading || !!scheduleLoading
  const agendaReady = !agendaBusy && !missing.length
  return (
    <>
      {partial && (
        <><PanelMessage type="warning" text={pool.data ? '目录部分来源未刷新，以下数据仅供核对' : '读取共享目录失败'} />
          <Button onClick={pool.retry}>重试</Button></>
      )}
      <div className="hub-cards" role="group" aria-label="今日活动">
        {sources.map((label, i) => {
          const done =
            i === 2 ? latest?.successCount : poolReady && sameDay ? results[i].filter((v) => !v.reason).length : undefined
          const total = i === 2 ? latest?.accountCount : rows.length
          const hint =
            i === 2
              ? latest
                ? latest.kind === 'test'
                  ? '测试 · 完成项'
                  : latest.kind === 'prize-query'
                    ? '查询 · 完成项'
                    : '定时 · 完成项'
                : runFailed
                  ? '读取失败'
                  : runs
                    ? '今日暂无批次'
                    : ''
              : !pool.data
                ? pool.failed
                  ? '未能读取'
                  : ''
                : partial ? '部分来源未刷新' : !sameDay
                  ? '今日待核对'
                  : !rows.length
                    ? '目录暂无号码'
                    : rows.length === done
                      ? '全部完成'
                      : rows.length - (done ?? 0) + ' 个待核对'
          return (
            <button
              key={label}
              type="button"
              aria-busy={i === 2 ? runsBusy : poolBusy}
              aria-pressed={selected === i}
              onClick={() => {
                setSelected(i)
                setAll(false)
                setLimit(6)
              }}
            >
              <span>{label}</span>
              <strong>
                {done == null ? '—' : done}
                {done != null && <small> / {total}</small>}
              </strong>
              <small>{hint}</small>
              {done != null && !!total && <progress aria-label={label + '完成进度'} max={total} value={done} />}
            </button>
          )
        })}
      </div>
      <div className="hub-split">
        <div>
          <section className="panel-surface hub-box" aria-busy={selected === 2 ? runsBusy : poolBusy}>
            <header>
              <h2>
                {sources[selected]} · {selected === 2 ? '今日批次' : '共享目录'}
              </h2>
              <Link to={paths[selected]}>
                活动详情 <ArrowUpRight size={14} />
              </Link>
            </header>
            {checked && (
              <p>
                {selected === 2 ? '最近批次' : '账号中心'} · {formatBeijingDateTime(new Date(checked).toISOString())}{' '}
                读取{selected === 2 && runFailed ? '，刷新失败，显示上次数据' : ''}
              </p>
            )}
            {selected < 2 ? (
              <>
                <div className="hub-controls">
                  <Button
                    type={!all ? 'primary' : 'default'}
                    onClick={() => {
                      setAll(false)
                      setLimit(6)
                    }}
                  >
                    待处理 {poolReady && sameDay ? needs.length : '—'}
                  </Button>
                  <Button
                    type={all ? 'primary' : 'default'}
                    onClick={() => {
                      setAll(true)
                      setLimit(6)
                    }}
                  >
                    全部 {poolReady ? rows.length : '—'}
                  </Button>
                </div>
                {list.slice(0, limit).map(({ n, reason: text }) => (
                  <Link
                    key={n.id}
                    className="hub-person"
                    to={'/v2/modules/accounts?number=' + encodeURIComponent(n.id)}
                  >
                    <strong>{n.phoneMasked}</strong>
                    <span data-ok={!text}>{text || '今日已完成'}</span>
                    <small>查看记录 ›</small>
                  </Link>
                ))}
                {poolReady && !list.length && (
                  <p role="status">{rows.length ? '全部完成' : '目录暂无号码'}</p>
                )}
                {list.length > limit && <Button onClick={() => setLimit((v) => v + 20)}>更多号码</Button>}
              </>
            ) : (
              <>
                {batches.map((run) => (
                  <Link
                    key={run.id}
                    className="hub-person"
                    to={commands + '?tab=records' + (run.planId ? '&planId=' + encodeURIComponent(run.planId) : '')}
                  >
                    <b>{run.title}</b>
                    <span>{formatBeijingDateTime(run.scheduledAt)}</span>
                    <small>
                      执行完成 {run.successCount ?? '—'} / {run.accountCount}
                    </small>
                  </Link>
                ))}
                {!runsBusy && !latest && <p>{runFailed ? '读取失败' : '今天尚无记录'}</p>}
                <Link to={commands + '?tab=records'}>查看全部批次 →</Link>
              </>
            )}
          </section>
          <section className="panel-surface hub-box" aria-busy={!notices.data && !notices.failed}>
            <header>
              <h2>最新通知</h2>
              <Link to="/v2/notifications">通知中心 →</Link>
            </header>
            {notices.data?.notifications?.[0] ? (
              <NoticeItem item={notices.data.notifications[0]} />
            ) : notices.failed || notices.data ? (
              <p>{notices.failed ? '推送记录暂不可用' : '暂无口令推送记录'}</p>
            ) : null}
          </section>
        </div>
        <section className="panel-surface hub-box" aria-busy={agendaBusy}>
          <header>
            <h2>今日计划</h2>
            <Link to="/v2/calendar">计划日历 →</Link>
          </header>
          {agendaReady && <p>{next ? '下次执行 · ' + next : '暂无后续安排'}</p>}
          {!!missing.length && <p role="status">{missing.join('、')} 暂未刷新</p>}
          {today.slice(0, 6).map((plan) => (
            <Link key={plan.key} className="hub-time" to={plan.href}>
              <time>{plan.at}</time>
              <div>
                <b>{plan.name}</b>
                <small>{plan.scope || plan.source}</small>
              </div>
            </Link>
          ))}
          {today.length > 6 && <Link to="/v2/calendar">查看全部 {today.length} 项</Link>}
          {!today.length && agendaReady && <p>今天没有已启用的计划</p>}
        </section>
      </div>
    </>
  )
}
