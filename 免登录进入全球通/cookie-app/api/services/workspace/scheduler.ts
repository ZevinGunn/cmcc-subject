import { WorkspaceCampaignScheduler } from './campaignScheduler.js'
import { getAdminById } from '../adminAuthStore.js'
import { getAccountById } from '../accountsStore.js'
import { workspaceGateway, WorkspaceError, type WorkspaceGateway } from './gateway.js'

type ScheduledTask = { id: string; owner: string; account_id: string; dueAt?: string; dispatchAt?: string; needsPreparation?: boolean }
type DispatchLimits = { preparing: number; sending: number }
const report = (phase: string, error: unknown) => console.warn(`[workspace scheduler] ${phase}`, {
  code: typeof (error as any)?.code === 'string' ? (error as any).code : 'WORKSPACE_UNAVAILABLE',
})

export class WorkspaceScheduler {
  private polling = false
  private active = new Map<string, Promise<void>>()
  private accounts = new Set<string>()
  private timers = new Map<string, { due: string; timer: ReturnType<typeof setTimeout> }>()
  private prepared = new Map<string, string>()
  private preparing = 0
  private sending = 0
  private limits: DispatchLimits = { preparing: 1, sending: 1 }

  constructor(private gateway: WorkspaceGateway = workspaceGateway, private adminById = getAdminById, private accountById = getAccountById) {}

  private async authorized(task: ScheduledTask) {
    const admin = await this.adminById(task.owner)
    if (!admin || admin.disabledAt) {
      await this.gateway.json(task.owner, 'POST', `/v1/lingxi/tasks/${task.id}/stop`, {})
      return false
    }
    const { account } = await this.gateway.json(task.owner, 'GET', `/v1/accounts/${task.account_id}`).catch(error => {
      if (error instanceof WorkspaceError && ['NOT_FOUND', 'ACCOUNT_DISABLED'].includes(error.code)) return { account: null }
      throw error
    })
    if (!account) {
      await this.gateway.json(task.owner, 'POST', `/v1/lingxi/tasks/${task.id}/stop`, {})
      return false
    }
    const source = account.sourceId ? await this.accountById(account.sourceId) : undefined
    if (account.sourceId && (!source || source.disabledAt || !source.cmccNativeAppCookie)) {
      await this.gateway.json(task.owner, 'POST', `/v1/lingxi/tasks/${task.id}/stop`, {})
      return false
    }
    return this.gateway.enabled()
  }

  private limitsFor(tasks: ScheduledTask[]): DispatchLimits {
    // 在途任务会从 due 列表消失，但仍须计入额度，避免后续轮询缩小并发。
    const accountCount = new Set([...this.accounts, ...tasks.map(task => `${task.owner}:${task.account_id}`)]).size
    const parallel = Math.max(1, accountCount)
    return { preparing: parallel, sending: parallel }
  }

  private dispatch(task: ScheduledTask, prepare: boolean, limits = this.limits) {
    const accountKey = `${task.owner}:${task.account_id}`
    if (!this.gateway.enabled() || this.active.has(task.id) || this.accounts.has(accountKey) ||
      (prepare ? this.preparing >= limits.preparing : this.sending >= limits.sending)) return
    this.accounts.add(accountKey)
    if (prepare) this.preparing++; else this.sending++
    const work = (async () => {
      try {
        if (!await this.authorized(task)) return
        await this.gateway.json(task.owner, 'POST', `/v1/lingxi/tasks/${task.id}/${prepare ? 'prepare' : 'run'}`, {})
        if (prepare && task.dueAt) this.prepared.set(task.id, task.dueAt)
      } catch (error) { report(prepare ? 'prepare' : 'run', error) }
      finally {
        this.active.delete(task.id)
        this.accounts.delete(accountKey)
        if (prepare) this.preparing--; else this.sending--
      }
    })()
    this.active.set(task.id, work)
  }

  async poll() {
    if (this.polling || !this.gateway.enabled()) return
    this.polling = true
    try {
      const { tasks } = await this.gateway.json<{ tasks: ScheduledTask[] }>('', 'GET', '/internal/due')
      this.limits = this.limitsFor(tasks)
      const known = new Set(tasks.map(task => task.id))
      for (const [id, scheduled] of this.timers) if (!known.has(id)) { clearTimeout(scheduled.timer); this.timers.delete(id) }
      for (const id of this.prepared.keys()) if (!known.has(id)) this.prepared.delete(id)
      for (const task of tasks) {
        const dispatchAt = task.dispatchAt || task.dueAt
        const delay = dispatchAt ? Date.parse(dispatchAt) - Date.now() : 0
        if (!Number.isFinite(delay)) continue
        const scheduled = this.timers.get(task.id)
        if (scheduled && (scheduled.due !== dispatchAt || delay <= 0)) { clearTimeout(scheduled.timer); this.timers.delete(task.id) }
        if (delay <= 0) this.dispatch(task, false, this.limits)
        else {
          if (!this.timers.has(task.id)) {
            const timer = setTimeout(() => {
              this.timers.delete(task.id)
              if (Date.parse(dispatchAt!) <= Date.now()) this.dispatch(task, false, this.limits)
            }, delay)
            timer.unref()
            this.timers.set(task.id, { due: dispatchAt!, timer })
          }
          if (task.needsPreparation ?? (this.prepared.get(task.id) !== task.dueAt)) this.dispatch(task, true, this.limits)
        }
      }
    } finally { this.polling = false }
  }

  async idle() { await Promise.all([...this.active.values()]) }
  close() { for (const scheduled of this.timers.values()) clearTimeout(scheduled.timer); this.timers.clear() }
}

export async function runWorkspaceSchedulerTick(gateway: WorkspaceGateway = workspaceGateway, adminById = getAdminById, accountById = getAccountById) {
  const scheduler = new WorkspaceScheduler(gateway, adminById, accountById)
  try { await scheduler.poll(); await scheduler.idle() } finally { scheduler.close() }
}

let started = false
export function startWorkspaceScheduler() {
  if (started) return
  started = true
  const scheduler = new WorkspaceScheduler()
  const campaigns = new WorkspaceCampaignScheduler()
  const credentialsTick = () => { void campaigns.checkCredentials().catch(error => report('credential-health', error)) }
  credentialsTick()
  const credentialsTimer = setInterval(credentialsTick, 30000)
  credentialsTimer.unref()
  const scheduleDailyCredentials = () => {
    const now = new Date(), next = new Date()
    next.setUTCHours(0, 0, 0, 0) // 北京时间 08:00
    if (next <= now) next.setUTCDate(next.getUTCDate() + 1)
    const timer = setTimeout(() => { credentialsTick(); scheduleDailyCredentials() }, next.getTime() - now.getTime())
    timer.unref()
  }
  scheduleDailyCredentials()
  // 与秒级派发分开。重启后由持久通知编号判重，整点额外唤醒一次。
  const reportsTick = () => { void campaigns.activityReports().catch(error => report('activity-reports', error)) }
  reportsTick()
  setInterval(reportsTick, 30000).unref()
  const scheduleNoon = () => {
    const now = new Date(), next = new Date(now)
    next.setUTCHours(4, 0, 0, 0)
    if (next <= now) next.setUTCDate(next.getUTCDate() + 1)
    setTimeout(() => { reportsTick(); scheduleNoon() }, next.getTime() - now.getTime()).unref()
  }
  scheduleNoon()
  const campaignTick = () => { void campaigns.poll().catch(error => report('campaign', error)) }
  campaignTick()
  const campaignTimer = setInterval(campaignTick, 1000)
  campaignTimer.unref()
  const notifyTick = () => { void campaigns.notify().catch(error => report('notification', error)) }
  notifyTick()
  const notificationTimer = setInterval(notifyTick, 1000)
  notificationTimer.unref()
  const tick = () => { void scheduler.poll().catch(error => report('poll', error)) }
  tick()
  const timer = setInterval(tick, 1000)
  timer.unref()
}
