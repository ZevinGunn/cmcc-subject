import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Button, DatePicker, Empty } from 'antd'
import PanelMessage from '../components/PanelMessage'
import dayjs from 'dayjs'
import type { V2Schedule } from '../lib/types'
import { bjDay, datePlus, forDay, useAgenda, nextTime } from '../lib/panelAgenda'

export default function PlanCalendar({ schedules, error, scheduleLoading }: { schedules: V2Schedule[]; error?: string; scheduleLoading?: boolean }) {
  const { plans, errors, loading } = useAgenda(schedules)
  const [choice, choose] = useState('')
  const [all, setAll] = useState(false)
  const day = choice || bjDay()
  const nextByKey = new Map(plans.map((p) => [p.key, nextTime(p, Date.now())]))
  const list = all ? [...plans].sort((a, b) => a.at.localeCompare(b.at)) : forDay(plans, day)
  const missing = [...errors, error && '通用计划'].filter(Boolean)
  const busy = loading || !!scheduleLoading
  const ready = !busy && !missing.length
  return (
    <section className="hub-box panel-surface" aria-busy={busy}>
      <header>
        <h2>执行安排 · 北京时间</h2>
        <Link to="/v2/workspace/activities">按号码查看活动计划</Link>
        <Link to="/v2/automations">管理通用计划 →</Link>
      </header>
      <PanelMessage type="warning" text={missing.length ? missing.join('、') + ' 未能刷新，仅显示已读取的计划' : undefined} />
      <div className="hub-controls">
        <Button
          onClick={() => {
            choose('')
            setAll(false)
          }}
        >
          今天
        </Button>
        <DatePicker
          allowClear={false}
          value={dayjs(day)}
          inputReadOnly
          onChange={(v) => {
            choose(v.format('YYYY-MM-DD'))
            setAll(false)
          }}
        />
        <Button onClick={() => setAll(!all)}>{all ? '按日期查看' : '全部计划'}</Button>
      </div>
      {!all && (
        <div className="hub-week" aria-label="日期选择">
          {Array.from({ length: 7 }, (_, i) => {
            const d = datePlus(day, i - 2),
              w = new Date(d + 'T00:00:00Z').getUTCDay()
            return (
              <button type="button" key={d} aria-pressed={day === d} onClick={() => choose(d)}>
                <small>周{'日一二三四五六'[w]}</small>
                <b>{d.slice(-2)}</b>
                <small>{ready ? forDay(plans, d).filter((p) => p.enabled).length : '—'} 项</small>
              </button>
            )
          })}
        </div>
      )}
      <p>
        {ready && <>{list.length} 项安排，已启用 {list.filter((p) => p.enabled).length} 项。</>}
        时间按配置展示，实际完成情况请查看记录。
      </p>
      {list.map((p) => {
        const next = nextByKey.get(p.key)
        return (
          <div className="hub-plan" key={p.key}>
            <time>{all && p.timezone && p.timezone !== 'Asia/Shanghai' ? next?.slice(11) || '—' : p.at}</time>
            <div>
              <b>{p.name}</b>
              <small>
                {[
                  p.source,
                  p.scope,
                  all && p.timezone && p.timezone !== 'Asia/Shanghai' && p.at + ' ' + p.timezone,
                  p.date || (p.days ? '每周' + p.days.map((d) => '一二三四五六日'[d - 1]).join('、') : '每天'),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </small>
            </div>
            <span>{!p.enabled ? '已暂停' : next ? '下次 ' + next : '无后续安排'}</span>
            <div>
              {p.history && <Link to={p.history}>记录</Link>} <Link to={p.href}>查看计划</Link>
            </div>
          </div>
        )
      })}
      {ready && !list.length && <Empty description="没有计划" />}
    </section>
  )
}
