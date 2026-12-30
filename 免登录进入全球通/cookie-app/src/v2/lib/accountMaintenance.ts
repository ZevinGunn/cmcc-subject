import { notifyWorkspaceAccountsChanged } from './workspaceApi'

export type MaintainedAccount = {
  id: string
  name?: string
  phone_masked: string
  source_app?: string
  package_name?: string
  credential_revision?: number
  status: 'active' | 'degraded' | 'login_required' | 'risk_blocked'
  message?: string
  has_auto_login?: boolean
  keepalive?: { last_ok_at?: number; next_due_at?: number }
  breaker?: { state?: string; reason_message?: string }
}

type MaintenanceEvent = { event_type: string; message: string; code?: string; created_at: number }
type AccountList = { accounts: MaintainedAccount[]; warning?: string; load_error?: string }

// 保活服务沿用独立的响应格式。账号身份和各活动状态仍以号码池为准。
async function request<T>(path: string, init: RequestInit): Promise<T> {
  const response = await fetch('/api/modules/cmcc-1/api/accounts' + path, {
    cache: 'no-store', credentials: 'same-origin', ...init, signal: init.signal ?? AbortSignal.timeout(45000),
  })
  if (response.status === 401 || response.status === 403) throw response
  const result = await response.json().catch(() => null)
  if (!response.ok || !result || result.error) throw new Error(result?.error || '未能确认账号维护结果，请刷新核对。')
  return result
}

export async function readMaintenance(signal: AbortSignal) {
  const data = await request<AccountList>('', { signal })
  if (!Array.isArray(data.accounts) || data.load_error) throw new Error('账号维护服务暂不可用。')
  return data
}

export async function readEvents(id: string, signal: AbortSignal) {
  const data = await request<{ events: MaintenanceEvent[] }>('/' + encodeURIComponent(id) + '/events?limit=30', { signal })
  if (!Array.isArray(data.events)) throw new Error('无法读取保活日志。')
  return data.events
}

export async function updateMaintenance(id: string, action: 'refresh' | 'reset-breaker' | 'rename', name?: string) {
  const rename = action === 'rename'
  const result = await request<{ account: MaintainedAccount; message: string }>(
    '/' + encodeURIComponent(id) + (rename ? '' : '/' + action),
    rename ? { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name?.trim() }) }
      : { method: 'POST' })
  if (result.account?.id !== id) throw new Error('账号已变化，请刷新核对。')
  notifyWorkspaceAccountsChanged()
  return result
}

export async function saveOrder(order: string[]) {
  const result = await request<{ accounts: MaintainedAccount[]; primary_changed: boolean; message: string }>('/reorder', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ account_ids: order }),
  })
  if (result.primary_changed) {
    try {
      sessionStorage.removeItem('lingxi-login')
      sessionStorage.removeItem('checkin:selected-account')
    } catch { /* 浏览器禁用存储时通过刷新同步主号。 */ }
  }
  if (result.accounts?.length !== order.length || !order.every((id, index) => result.accounts[index]?.id === id)) {
    throw new Error('未能确认账号顺序，请刷新核对。')
  }
  notifyWorkspaceAccountsChanged()
  return result.message
}
