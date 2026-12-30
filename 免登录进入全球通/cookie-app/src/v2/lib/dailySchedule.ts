import dayjs from 'dayjs'
import utc from 'dayjs/plugin/utc'
import timezone from 'dayjs/plugin/timezone'
import type { V2Schedule } from './types'

dayjs.extend(utc)
dayjs.extend(timezone)

type DailyPlan = Pick<V2Schedule, 'enabled' | 'timezone' | 'times'>

// 只预测下一次计划时间。实际触发、错过补偿和重复抑制仍由原调度器负责。
export function dailyScheduleNext(plan: DailyPlan, now = Date.now()): string | undefined {
  if (!plan.enabled) return
  const zone = plan.timezone || 'Asia/Shanghai'
  const times = plan.times.filter(t => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)).sort()
  if (!times.length) return
  const format = 'YYYY-MM-DD HH:mm'
  if (zone === 'Asia/Shanghai') {
    const current = dayjs.utc(now).utcOffset(480)
    const next = times.find(t => t > current.format('HH:mm'))
    return current.add(next ? 0 : 1, 'day').format('YYYY-MM-DD') + ' ' + (next || times[0])
  }
  try {
    const local = dayjs(now).tz(zone)
    for (let d = 0; d < 3; d++) {
      const date = local.add(d, 'day').format('YYYY-MM-DD')
      for (const time of times) {
        const expected = date + ' ' + time
        const at = dayjs.tz(expected, zone)
        // 夏令时跳过的本地分钟不能显示为已安排。
        if (at.valueOf() > now && at.format(format) === expected) return at.tz('Asia/Shanghai').format(format)
      }
    }
  } catch {
    // 未知时区的旧计划应显示待核对，避免误报为北京时间。
    return
  }
}
