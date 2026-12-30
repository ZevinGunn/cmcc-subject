import { bjDay, datePlus, isoWeekday } from './panelDates'
import type { WorkspaceAccount, WorkspaceTask } from './workspaceApi'

export type CampaignSettings = { name?: string; revision?: number; enabled: boolean; accountIds: string[]; weekdays: number[]; startTime: string; endTime: string; burstCount: number; runDate?: string; intervalMs?: number }
export type BurstReply = { number: number; state: string; sentAt?: string; finishedAt?: string; firstReplyAt?: string; output?: string; error?: string; conversationId?: string }
export type BurstTask = WorkspaceTask & { excludedAtWarmup?: boolean; testVerdict?: string; updatedAt?: string; isTest?: boolean; testRunId?: string; campaignDate?: string; burstCount: number; burstResults?: BurstReply[]; lastFinishedAt?: string }
export type CampaignRun = { successCount?: number; stoppedCount?: number; missingCount?: number; planId?: string; testSummary?: string; phraseDate?: string; phraseRevision?: number; planRevision?: number; planName?: string; id: string; kind: string; title: string; state: string; scheduledAt?: string; completedAt?: string; taskIds: string[]; tasks: BurstTask[]; accountCount?: number; completedCount?: number }
export type Notification = { id: string; title: string; state: string; updatedAt: string; deliveryMessage?: string }
export type Plan = { planId: string; settings: CampaignSettings; phrase: { date: string; message: string; revision?: number } }
export type Snapshot = { testing?: boolean; pagedHistory?: boolean; plans?: Plan[]; savedPlanId?: string; removedAccounts?: number; settings: CampaignSettings; phrase: Plan['phrase']; serverTime: string; tasks: BurstTask[]; runs?: CampaignRun[]; notifications: Notification[]; notificationsEnabled?: boolean }

type CampaignSource = Pick<WorkspaceAccount, 'id' | 'credentialKind' | 'revision'> & {
  eligible: boolean; reason: string | null; canVerify: boolean
  appCheckUntil?: string | null; lingxiCheckUntil?: string | null
}
export type CampaignPool = {
  checkedAt: string
  numbers: { phoneMasked: string; sources: CampaignSource[] }[]
}

export const plansFor = (data: Snapshot): Plan[] => data.plans ?? [{ planId: 'weekly', settings: data.settings, phrase: data.phrase }]
export const planName = (plan: Plan) => plan.settings.name || '默认计划'

export const states: Record<string, string> = { scheduled: '等待发送', running: '正在发送', completed: '已收到回复', failed: '未完成', unknown: '结果待核对', missed: '错过窗口', stopped: '已停止', pending: '等待推送', submitting: '推送结果待核对', submitted: '已提交推送' }
export const stamp = (value?: string) => value ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) + '.' + String(new Date(value).getUTCMilliseconds()).padStart(3, '0') : '未记录'

// 服务端按来源判定资格。号码以服务端分组为准，脱敏显示相同也不能合并。
export function campaignRoster(pool: CampaignPool, draft: string[], original: ReadonlySet<string>) {
  const ids: string[] = []
  const preferred = new Map<string, string>()
  const selected = new Set(draft)
  let originalAvailable = 0
  const accounts = pool.numbers.flatMap(({ phoneMasked, sources }) => {
    // 只使用同一真实号码内服务端排序最靠前的双有效来源。禁用或移除的来源不允许迁移。
    const chosen = sources.find(source => source.eligible === true)
    if (chosen) {
      ids.push(chosen.id)
      for (const source of sources) preferred.set(source.id, chosen.id)
      if (sources.some(source => original.has(source.id))) originalAvailable++
    }
    const alternatives = sources.length > 1 ? sources.map(item => item.id) : []
    return sources.map(source => ({
      ...source, phoneMasked, alternatives,
      label: source.id === chosen?.id ? '均有效' : source.reason || (source.eligible ? '同号已有可用来源' : '来源待核实'),
    }))
  })
  const selectedIds = [...new Set(draft.flatMap(id => preferred.get(id) ?? []))]
  return { ids, accounts, originalAvailable, selectedIds,
    pending: accounts.filter(a => !preferred.has(a.id) && a.canVerify && original.has(a.id) && selected.has(a.id)) }
}

const WARMUP_MS = 10 * 60 * 1000

function clockMs(clock: string) {
  const [hours, minutes, seconds] = clock.split(':').map(Number)
  return Math.round(((hours * 60 + minutes) * 60 + seconds) * 1000)
}

function windowMs(settings: CampaignSettings) {
  return (clockMs(settings.endTime) - clockMs(settings.startTime) + 86400000) % 86400000
}

export function windowHint(settings: CampaignSettings) {
  const ms = clockMs(settings.startTime)
  const warmup = new Date(ms - WARMUP_MS).toISOString().slice(11, 23)
  const next = settings.endTime < settings.startTime
  const atMidnight = next && settings.burstCount > 1 && !settings.intervalMs && clockMs(settings.endTime) > 0
  const hint = atMidnight ? '，均分时有一次对齐零点'
    : next && settings.burstCount === 1 ? '，单次仅在开始时发送'
    : next && !clockMs(settings.endTime) ? '，结束时刻不发送'
    : next ? '，按设定间隔发送' : ''
  return '北京时间 · ' + (ms < WARMUP_MS ? '前一日 ' : '') + warmup + ' 预热 · ' +
    (next ? '次日 ' : '') + settings.endTime + ' 结束' + hint + '。'
}

export function campaignTiming(settings: CampaignSettings, serverTime: string) {
  const now = Date.parse(serverTime)
  const localDay = bjDay(now)
  let day = settings.runDate || localDay
  if (!settings.runDate) {
    for (let offset = -1; offset < 7; offset++) {
      const candidate = datePlus(localDay, offset)
      if (!settings.weekdays.includes(isoWeekday(candidate))) continue
      // 昨天的计划可能仍在跨零点的发送窗口内。
      if (offset >= 0 || Date.parse(candidate + 'T' + settings.startTime + '+08:00') + windowMs(settings) > now) {
        day = candidate
        break
      }
    }
  }
  const start = Date.parse(day + 'T' + settings.startTime + '+08:00')
  const end = start + windowMs(settings)
  const status = now >= end ? '已结束' : now >= start - WARMUP_MS ? '即将开始' : '未开始'
  return { start, end, status }
}

export function shiftStart(settings: CampaignSettings, startTime: string) {
  const start = clockMs(startTime)
  const span = windowMs(settings)
  const clock = (ms: number) => new Date(ms).toISOString().slice(11, 23)
  return {
    ...settings, startTime,
    endTime: clock(start + (span >= 1000 && span <= 30000 ? span : 5000)),
  }
}

export function planProblem(settings: CampaignSettings, now: string) {
  const { runDate, enabled, weekdays, accountIds, intervalMs, burstCount } = settings
  if (runDate && enabled && campaignTiming(settings, now).end <= Date.parse(now)) return '这次发送已结束，请调整日期或时间。'
  if (!runDate && !weekdays.length) return '请至少选择一个执行日。'
  const duration = windowMs(settings)
  if (duration < 1000 || duration > 30000) return '发送窗口须为 1 至 30 秒，可跨零点。'
  if (intervalMs && (!Number.isInteger(intervalMs) || intervalMs < 0 || (burstCount - 1) * intervalMs >= duration))
    return '发送间隔须为整数毫秒，最后一次须早于结束时间。'
  if (enabled && !accountIds.length) return '启用计划前请选择参与账号。'
}
