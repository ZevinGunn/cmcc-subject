import { ApiClientError, requestApiData } from './api'

export type WorkspaceAccount = { id: string; phoneMasked: string; source: string; sourceId?: string; credentialKind?: string; revision?: number; state: string; updatedAt: string; verifiedAt?: string; lastError?: string }
export type WorkspaceConversation = { id: string; accountId: string; title: string; updatedAt: string }
export type WorkspaceCard = { kind: 'suggestion' | 'summary' | 'comparison'; title: string; text?: string; items?: Array<{ label: string; value: string }> }
export type WorkspaceMessage = { id: string; conversationId: string; input: string; output: string; state: string; createdAt: string; cardCount?: number; cards?: WorkspaceCard[]; error?: { message: string } }
export type WorkspaceCapturePreview = { id: string; phoneMasked: string; appVersion: string; encryptionVersion: number }
export type WorkspaceTask = { id: string; accountId: string; message: string; state: string; dueAt?: string; completedCount: number; remaining: number; lastResult?: string; conversationId?: string; preparedAt?: string; preparationState?: string; sendWindowSeconds?: number; maxAttempts?: number; attemptCount?: number; lastScheduledAt?: string; lastStartedAt?: string; lastSentAt?: string; lastFirstReplyAt?: string; lastFinishedAt?: string; lastReply?: string }
export type WorkspaceStatus = { enabled: boolean; available: boolean; canManageCommands?: boolean; protocolRevision?: string; capabilities?: string[]; scheduler?: { concurrency: number; threads: number; warmupSeconds: number; pollMilliseconds: number } }
export type WorkspaceCloudAccount = {
  id: string
  sourceId?: string
  phoneMasked: string
  sessionState: 'active' | 'expired' | 'missing' | 'unknown'
  sessionUpdatedAt?: string
  sessionCheckedAt?: string
  sessionInvalidAt?: string
  globalTokenAvailable: boolean
  cmccCookieAvailable: boolean
}
export type WorkspaceCloudSnapshot = {
  revision: string
  accounts: WorkspaceCloudAccount[]
  capabilities: string[]
  activities: Array<{ id: string; title: string; kind: 'query' | 'task' | 'exchange'; availability: 'ready' | 'needs_ticket' | 'manual' }>
}

function workspaceRequestUrl(route: string): string {
  const url = new URL(`/api/workspace/v1${route}`, window.location.origin)
  const params = new URLSearchParams(window.location.search)
  const publicLinkId = params.get('publicLinkId') || params.get('link')
  if (publicLinkId && !url.searchParams.has('publicLinkId')) url.searchParams.set('publicLinkId', publicLinkId)
  return `${url.pathname}${url.search}`
}

const accountsChanged = 'cmcc:workspace-accounts-changed'
// 与共享账号中心、活动账号页面原有的 account-window.js 使用同一个信号。
const sharedChannel = 'shared-app-accounts'
const accountSignal = 'accounts-changed'

function accountChannel() {
  try { return window.BroadcastChannel && new window.BroadcastChannel(sharedChannel) }
  catch { return undefined }
}

// 仅通知重新读取，各标签按自己的身份和权限查询。发送端单独建通道，本页订阅也能收到。
export function notifyWorkspaceAccountsChanged() {
  const channel = accountChannel()
  if (channel) {
    try { channel.postMessage({ type: accountSignal }); return }
    catch { /* 浏览器禁止广播时回退到本页事件和 storage */ }
    finally { channel.close() }
  }
  window.dispatchEvent(new Event(accountsChanged))
  try {
    window.localStorage.setItem(accountsChanged, '')
    window.localStorage.removeItem(accountsChanged)
  } catch { /* 存储被禁用时其他标签仍可聚焦刷新 */ }
}

export function onWorkspaceAccountsChanged(listener: () => void): () => void {
  const channel = accountChannel()
  if (channel) channel.onmessage = event => { if (event.data?.type === accountSignal) listener() }
  const refresh = () => listener()
  const onStorage = (event: StorageEvent) => {
    if (event.key === accountsChanged && event.newValue === '') listener()
  }
  window.addEventListener(accountsChanged, refresh)
  window.addEventListener('storage', onStorage)
  return () => {
    channel?.close()
    window.removeEventListener(accountsChanged, refresh)
    window.removeEventListener('storage', onStorage)
  }
}

export function workspaceRequest<T>(route: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const request = requestApiData<T>(workspaceRequestUrl(route), { method, signal, headers: { 'X-Workspace-Client': '1', 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const path = route.split('?', 1)[0]
  const writesAccount = method === 'POST' && (
    path === '/accounts/import-har' || path === '/accounts/link' || path === '/auth/login' ||
    /^\/accounts\/[^/]+\/refresh$/.test(path)
  ) || method === 'DELETE' && /^\/(accounts|number-pool)\/[^/]+$/.test(path)
  if (!writesAccount) return request
  return request.then(data => {
    notifyWorkspaceAccountsChanged()
    return data
  })
}

export type WorkspaceVerification = { ok: boolean; appOk?: boolean; message?: string }

type SyncResult = { ok: boolean; message?: string }
export type AccountUpdate = {
  account: WorkspaceAccount; verification?: WorkspaceVerification
  moduleSync?: SyncResult; activitySync?: SyncResult
}

export function syncWarning({ moduleSync, activitySync }: Pick<AccountUpdate, 'moduleSync' | 'activitySync'>) {
  return [
    moduleSync?.ok === false && (moduleSync.message || '账号中心同步未确认，请稍后核对。'),
    activitySync?.ok === false && (activitySync.message || '活动账号同步未确认，请稍后核对。'),
  ].filter(Boolean).join(' · ')
}

export async function verifyWorkspaceAccount(previous: Pick<WorkspaceAccount, 'id' | 'phoneMasked' | 'credentialKind' | 'revision'>) {
  const mobile = previous.credentialKind === 'mobile_cache' || previous.credentialKind === 'sms'
  const body = mobile ? { verifyMobileSession: true, revision: previous.revision } : {}
  const { account, verification, moduleSync, activitySync } = await workspaceRequest<AccountUpdate>(
    `/accounts/${encodeURIComponent(previous.id)}/refresh`, 'POST', body,
  )
  if (account?.id !== previous.id || account.phoneMasked !== previous.phoneMasked) throw new Error('账号已变化，请刷新核对')
  if (!mobile) return { account, verification: { ok: account.state === 'ready' } as WorkspaceVerification, moduleSync, activitySync }
  if (!verification || (verification.ok && (verification.appOk !== true || account.state !== 'ready'))) {
    throw new Error('没有收到完整的 App 与灵犀核验结果，请刷新核对')
  }
  return { account, verification, moduleSync, activitySync }
}

type WorkspaceStreamEvent =
  | { type: 'start'; messageId: string }
  | { type: 'delta'; text: string }
  | { type: 'clear' }
  | { type: 'card'; card?: WorkspaceCard }
  | { type: 'existing'; message: WorkspaceMessage }
  | { type: 'error'; message: string }
  | { type: 'done'; state: string }

export async function streamWorkspaceMessage(id: string, message: string, requestId: string, signal: AbortSignal, onEvent: (event: WorkspaceStreamEvent) => void) {
  const response = await fetch(workspaceRequestUrl(`/lingxi/conversations/${encodeURIComponent(id)}/messages`), {
    method: 'POST', credentials: 'same-origin', headers: { 'X-Workspace-Client': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, requestId }), signal,
  })
  if (!response.ok) {
    let error: { message?: string; errorCode?: string } | undefined
    try { error = await response.json() } catch { /* 网关错误不能作为业务数据 */ }
    throw new ApiClientError({ status: response.status, message: error?.message || `对话连接失败（HTTP ${response.status}）`, errorCode: error?.errorCode })
  }
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) throw new Error('服务未返回流式回复')
  const reader = response.body.getReader(), decoder = new TextDecoder()
  let buffer = '', finished = false
  const dispatch = (block: string) => {
    const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
    if (!data) return
    const event = JSON.parse(data)
    if (event.type === 'done' || event.type === 'existing') finished = true
    onEvent(event)
  }
  try {
    while (true) {
      const { value, done } = await reader.read()
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true })
      if (buffer.length > 2_000_000) throw new Error('单条回复超过接收上限')
      let boundary: RegExpExecArray | null
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        dispatch(buffer.slice(0, boundary.index))
        buffer = buffer.slice(boundary.index + boundary[0].length)
      }
      if (done) break
    }
    if (buffer.trim()) dispatch(buffer)
    if (!finished) throw new Error('连接提前结束，已保留部分回复，请核对记录后再试')
  } finally { await reader.cancel().catch(() => undefined) }
}
