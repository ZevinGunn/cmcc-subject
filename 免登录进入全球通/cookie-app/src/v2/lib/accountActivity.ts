import { useEffect, useState } from 'react'
import type { AccountSummary } from './types'

const day = 86_400_000
const offset = 8 * 3_600_000
export function beijingDay(now: number) {
  return new Date(now + offset).toISOString().slice(0, 10)
}

// 列表在后台停留跨日后也要重算“今日”，无需额外网络请求。
export function useBeijingDay() {
  const [today, setToday] = useState(() => beijingDay(Date.now()))
  useEffect(() => {
    let timer: number
    const sync = () => {
      clearTimeout(timer)
      const now = Date.now()
      setToday(beijingDay(now))
      timer = window.setTimeout(sync, day - (now + offset) % day + 20)
    }
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [])
  return today
}

type GlobalSignInput = Pick<AccountSummary, 'qqtSignUpdatedAt' | 'qqtSignState'> & {
  qqtSignStatus?: string
}

export function globalSignStatus(raw?: GlobalSignInput, now = Date.now()) {
  const at = Date.parse(raw?.qqtSignUpdatedAt ?? '')
  const unknown = (label: string) => ({ state: 'unknown' as const, label })
  if (!Number.isFinite(at)) return unknown('全球通签到待查询')
  if (at > now + 60_000 || beijingDay(at) !== beijingDay(now)) {
    return unknown('全球通签到待核对 · ' + beijingDay(at).slice(5) + ' 同步')
  }
  // 兼容旧的全球通状态枚举，不能混用其他活动的 signStatus 或靠子串猜测。
  const state = raw?.qqtSignState ?? raw?.qqtSignStatus
  if (state === 'signed' || state === '已签到') return { state: 'signed' as const, label: '全球通今日已签到' }
  if (state === 'unsigned' || state === '未签到') return { state: 'unsigned' as const, label: '全球通今日未签到' }
  return unknown('全球通今日结果待确认')
}
