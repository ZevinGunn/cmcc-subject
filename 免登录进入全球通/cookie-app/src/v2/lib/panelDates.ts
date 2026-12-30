import dayjs from 'dayjs'
import { dailyScheduleNext } from './dailySchedule'

export const bjDay = (ms = Date.now()) => new Date(ms + 28800000).toISOString().slice(0, 10)
export const datePlus = (date: string, offset: number) =>
  new Date(Date.parse(date + 'T00:00:00Z') + offset * 86400000).toISOString().slice(0, 10)
export const isoWeekday = (date: string) => new Date(date + 'T00:00:00Z').getUTCDay() || 7

export type Plan = {
  key: string
  name: string
  at: string
  enabled: boolean
  href: string
  source: string
  days?: number[]
  date?: string
  history?: string
  scope?: string
  timezone?: string
}

export function inBeijing(plan: Plan, date: string) {
  if (!plan.timezone || plan.timezone === 'Asia/Shanghai') return plan
  // 通用计划以原时区的墙上时间运行，夏令时缺失的分钟不转成其他执行时间。
  try {
    for (const offset of [-1, 0, 1]) {
      const expected = datePlus(date, offset) + ' ' + plan.at
      const local = dayjs.tz(expected, plan.timezone)
      if (local.format('YYYY-MM-DD HH:mm') !== expected) continue
      const bj = local.tz('Asia/Shanghai')
      if (bj.format('YYYY-MM-DD') === date) return { ...plan, at: bj.format('HH:mm') }
    }
  } catch {
    // 旧配置可能含无效时区。保留原计划供管理员核对。
  }
}

export function forDay(plans: Plan[], date: string) {
  const weekday = isoWeekday(date)
  return plans
    .filter((p) => (p.date ? p.date === date : !p.days || p.days.includes(weekday)))
    .map((p) => inBeijing(p, date))
    .filter((p): p is Plan => !!p)
    .sort((a, b) => a.at.localeCompare(b.at) || a.key.localeCompare(b.key))
}

export function nextTime(plan: Plan, now: number) {
  if (!plan.enabled) return
  if (plan.timezone) return dailyScheduleNext({ enabled: true, times: [plan.at], timezone: plan.timezone }, now)
  const day = bjDay(now)
  for (let i = 0; i <= 7; i++) {
    const date = plan.date || datePlus(day, i)
    if (forDay([plan], date).length && Date.parse(date + 'T' + plan.at + '+08:00') > now) return date + ' ' + plan.at
    if (plan.date) break
  }
}
