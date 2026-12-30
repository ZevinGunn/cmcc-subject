import { getAdminById, getAdminByUsername } from '../adminAuthStore.js'
import { isPushPlusEnabled } from '../pushplus.js'
import { submitManagedNotification } from '../notificationBridge.js'
import { workspaceGateway, type WorkspaceGateway } from './gateway.js'
import { getPrisma } from '../prisma.js'

const businessActivities: Record<string, string> = {
  sign: 'qqt', refresh_and_sign: 'qqt', global_telecom_daily: 'qqt', yunpan_activate: 'cloud', cmcc_auto_checkin: 'app',
}
async function dailyBusinessResults(day: string) {
  const start = new Date(day + 'T00:00:00+08:00')
  const items = await getPrisma().batchTaskItem.findMany({
    where: { updatedAt: { gte: start, lt: new Date(+start + 86400000) }, account: { disabledAt: null, userId: null },
      task: { type: { in: Object.keys(businessActivities) } } },
    select: { accountId: true, status: true, task: { select: { type: true } } },
    orderBy: { updatedAt: 'desc' },
  })
  const latest = new Map<string, { id: string; slug: string; state: string }>()
  for (const item of items) {
    const slug = businessActivities[item.task.type], id = item.accountId, key = slug + ':' + id
    if (!latest.has(key)) latest.set(key, { id, slug, state: item.status === 'success' ? 'done' : item.status })
  }
  return [...latest.values()]
}

type Notice = { id: string; owner: string; title: string; content: string; manual?: boolean }
type Delivery = Pick<Notice, 'title' | 'content' | 'manual'> & { commandNotice?: 'warmup' | 'result' }
type DeliveryResult = { accepted: boolean; message?: string }
type NotificationSender = (notice: Delivery) => Promise<DeliveryResult | boolean>

export async function sendWorkspaceNotification(notice: Delivery): Promise<DeliveryResult> {
  if (!isPushPlusEnabled()) return { accepted: false, message: 'PushPlus 未启用或没有可用接收人' }
  let managed: Awaited<ReturnType<typeof submitManagedNotification>> = null
  let managedError = ''
  try { managed = await submitManagedNotification('cookie-events', notice) }
  catch (error) { managedError = error instanceof Error ? error.message : '统一推送队列写入失败' }
  if (managed?.accepted) return { accepted: true, message: '统一推送队列已接收，等待 PushPlus 发送' }
  const token = String(process.env.PUSHPLUS_TOKEN || '').trim()
  if (!token) return { accepted: false, message: managedError || (managed?.skipped === 'disabled' ? '统一推送服务已停用，当前进程未配置直接 PushPlus Token' : 'PushPlus 接收配置缺失') }
  try {
    const response = await fetch('https://www.pushplus.plus/send', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000),
      body: JSON.stringify({ token, title: notice.title, content: notice.content, template: 'txt', ...(process.env.PUSHPLUS_CHANNEL ? { channel: process.env.PUSHPLUS_CHANNEL } : {}) }),
    })
    let payload: any = null
    try { payload = await response.json() } catch { /* keep a safe status message */ }
    if (response.ok && Number(payload?.code) === 200) return { accepted: true, message: 'PushPlus 已受理' }
    return { accepted: false, message: `PushPlus 未受理（HTTP ${response.status}，业务码 ${payload?.code || '未知'}）` }
  } catch (error) {
    return { accepted: false, message: `PushPlus 请求失败：${error instanceof Error ? error.message : '网络异常'}` }
  }
}

export class WorkspaceCampaignScheduler {
  private polling = false
  private notifying = false
  private checkingCredentials = false
  private reporting = false
  private business?: { day: string; rows: Awaited<ReturnType<typeof dailyBusinessResults>> }
  constructor(private gateway: WorkspaceGateway = workspaceGateway, private adminById = getAdminById, private send: NotificationSender = sendWorkspaceNotification, private enabled = isPushPlusEnabled) {}

  async poll() {
    if (this.polling || !this.gateway.enabled()) return
    this.polling = true
    try {
      await this.gateway.json('', 'POST', '/internal/campaigns', {})
    } finally { this.polling = false }
  }

  async activityReports(lookup = getAdminByUsername, readBusiness = dailyBusinessResults, now = Date.now()) {
    if (this.reporting || !this.gateway.enabled()) return
    this.reporting = true
    try {
      const admin = await lookup('admin')
      if (admin?.role !== 'super_admin' || admin.username !== 'admin' || admin.disabledAt || admin.id.startsWith('portal:')) return
      const local = new Date(now + 8 * 3600000)
      const day = local.toISOString().slice(0, 10)
      if (local.getUTCHours() >= 12 && this.business?.day !== day) {
        try { this.business = { day, rows: await readBusiness(day) } }
        catch { console.warn('[workspace scheduler] 今日业务记录暂不可用') }
      }
      await this.gateway.json(admin.id, 'POST', '/internal/activity-reports', {
        legacy: this.business?.day === day ? this.business.rows : [],
      })
    } finally { this.reporting = false }
  }

  async checkCredentials() {
    if (this.checkingCredentials || !this.gateway.enabled()) return
    this.checkingCredentials = true
    try {
      const { owners } = await this.gateway.json<{ owners: string[] }>('', 'GET', '/internal/credential-health/due')
      for (const owner of owners) {
        const admin = await this.adminById(owner)
        if (admin && !admin.disabledAt) await this.gateway.json(owner, 'POST', '/v1/credential-health/run', {
          includeModules: admin.role === 'super_admin' && admin.username === 'admin' && !owner.startsWith('portal:'),
        })
      }
    } finally { this.checkingCredentials = false }
  }

  async notify() {
    if (this.notifying || !this.gateway.enabled() || !this.enabled()) return
    this.notifying = true
    try {
      const { notifications } = await this.gateway.json<{ notifications: Notice[] }>('', 'GET', '/internal/notifications')
      for (const notice of notifications) {
        const admin = await this.adminById(notice.owner)
        if (!admin || admin.disabledAt) continue
        const { claimed } = await this.gateway.json<{ claimed: boolean }>(notice.owner, 'POST', `/v1/notifications/${notice.id}/claim`, {})
        if (!claimed) continue
        let result: DeliveryResult = { accepted: false, message: '推送结果待核对' }
        try {
          const content = notice.title === '灵犀口令填写提醒' ? `${notice.content}\n${new URL('/v2/workspace/commands', process.env.PUBLIC_BASE_URL || 'https://home.1008086.xyz').href}` : notice.content
          // 只认工作台签发的批次编号，不根据可编辑的标题、计划名或回复正文判断。
          const commandNotice = notice.id.startsWith('warmup-') ? 'warmup' : notice.id.startsWith('weekly-') ? 'result' : undefined
          const sent = await this.send({ title: notice.title, content, ...(notice.manual === true ? { manual: true } : {}),
            ...(commandNotice ? { commandNotice } : {}) })
          result = typeof sent === 'boolean' ? { accepted: sent, message: sent ? 'PushPlus 已受理' : '推送未受理' } : sent
        } catch { /* 发送后断连不重发，防止重复通知。 */ }
        await this.gateway.json(notice.owner, 'POST', `/v1/notifications/${notice.id}/finish`, { submitted: result.accepted, deliveryMessage: result.message })
      }
    } finally { this.notifying = false }
  }
}
