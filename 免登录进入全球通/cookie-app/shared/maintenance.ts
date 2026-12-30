export const labels = {
  cloud: '云盘', member: '全球通会员', star: '全球通星动日',
  home: '10086 首页', wed: '周三充值日', apps: '云手机及云应用',
}
export type Channel = keyof typeof labels
export const states = { success: '成功', failed: '失败', skipped: '跳过' }
export type Outcome = keyof typeof states
export type Checks = Partial<Record<Channel, Outcome>>
export const channels = Object.keys(labels) as Channel[]

export function summary(checks: Checks) {
  return channels.map(key => labels[key] + ' ' + states[checks[key] ?? 'skipped']).join(' · ')
}

// Existing task records store a human-readable message. Only count complete reports.
export function channelTotals(items: {message?: string | null; status: string}[]) {
  const counts = channels.map(key => ({ key, success: 0, failed: 0, skipped: 0 }))
  let completed = 0
  for (const item of items) {
    if (!(item.status in states)) continue
    const parts = item.message?.split('\n', 1)[0].split(' · ') ?? []
    const outcomes = channels.map((key, i) => (Object.keys(states) as Outcome[])
      .find(status => parts[i] === labels[key] + ' ' + states[status]))
    if (outcomes.some(status => !status)) continue
    outcomes.forEach((status, index) => { counts[index][status!]++ })
    completed++
  }
  return completed ? counts : []
}
