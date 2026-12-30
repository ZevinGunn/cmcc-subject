import { managedNotificationService, sendManagedNotification } from './notificationBridge.js'

function getPushPlusToken(): string {
  return String(process.env.PUSHPLUS_TOKEN || '').trim()
}

function getPushPlusChannel(): string | undefined {
  const value = String(process.env.PUSHPLUS_CHANNEL || '').trim()
  return value || undefined
}

export function isPushPlusEnabled(): boolean {
  const managed = managedNotificationService('cookie-events')
  if (managed) return managed.enabled
  const token = getPushPlusToken()
  if (!token) return false
  const raw = String(process.env.PUSHPLUS_ENABLED || '1').trim().toLowerCase()
  return !['0', 'false', 'off', 'no'].includes(raw)
}

export async function pushPlusSend(args: {
  title: string
  content: string
  template?: 'txt' | 'html' | 'json' | 'markdown'
  token?: string
  channel?: string
  manual?: boolean
}): Promise<void> {
  try {
    const service = /抢购|领取结果/.test(args.title) ? 'qqt-rush' : /同步/.test(args.title) ? 'qqt-sync' : 'cookie-events'
    if (await sendManagedNotification(service, { title: args.title, content: args.content, ...(args.manual === true ? { manual: true } : {}), ...(args.token ? { token: args.token, channel: args.channel } : {}) })) return
  } catch {
    console.error('统一推送服务未接收通知，本条未自动重试')
    return
  }
  const token = String(args.token || '').trim() || getPushPlusToken()
  if (!token) return
  if (!String(args.token || '').trim() && !isPushPlusEnabled()) return
  try {
    const payload: Record<string, unknown> = {
      token,
      title: args.title,
      content: args.content,
      template: args.template || 'markdown',
    }
    const channel = String(args.channel || '').trim() || getPushPlusChannel()
    if (channel) payload.channel = channel
    const res = await fetch('http://www.pushplus.plus/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!res.ok) {
      console.error(`PushPlus send failed: HTTP ${res.status}`)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`PushPlus send error: ${message}`)
  }
}
