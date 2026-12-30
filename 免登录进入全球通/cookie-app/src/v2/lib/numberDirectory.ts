import { requestApiData } from './api'

export const sources = { sms: 'App 验证码', mobile_cache: 'HAR 导入', snapshot: '账号快照', module: 'App 保活' }
export type Source = {
  id: string
  kind: keyof typeof sources
  state: string
  revision?: number
  health?: string
  lingxi?: string
  checkedAt?: string
  appCheckUntil?: string | null
  verifiedAt?: string
  lingxiCheckUntil?: string | null
  moduleAccountId?: string
}
export type PoolNumber = {
  id: string
  phoneMasked: string
  removalVersion?: string
  sources: Source[]
  health?: string
  lingxi?: string
  welfare?: string
  welfareSelected?: boolean
  checkinToday?: 'signed' | 'unsigned' | 'unknown'
  welfareToday?: 'completed' | 'failed' | 'unknown'
  recharge?: string
  rechargeSession?: 'pending' | 'preparing' | 'retry'
  activities?: { name: string; state: string; at: string }[]
}
export type Directory = { numbers: PoolNumber[]; unavailable?: string[]; day?: string }

// 目录和首页使用同一个读取函数，在同一管理员会话内共享缓存和在途请求。
export async function readPool(signal: AbortSignal) {
  const data = await requestApiData<Directory>('/api/workspace/v1/number-pool', {
    signal, cache: 'no-store', headers: { 'X-Workspace-Client': '1' },
  })
  if (!Array.isArray(data?.numbers)) throw new Error('号码目录无效')
  return data
}

export function authorization(state?: string) {
  if (!state) return '未关联'
  return state === 'valid' ? '有效' : state === 'login_required' ? '失效' : '待确认'
}

export function verifiedTime(value?: string) {
  if (!value || !Number.isFinite(Date.parse(value))) return '暂无验证记录'
  return new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
}

// 旧短信会话缺少活动模块绑定时仍应可见。不能凭相同掩码指向已有授权，也不能自动扩大定时任务。
export function needsActivitySync(n: PoolNumber) {
  return !n.sources.some(s => s.kind === 'module') &&
    n.sources.some(s => s.kind === 'sms' && s.health === 'valid')
}
