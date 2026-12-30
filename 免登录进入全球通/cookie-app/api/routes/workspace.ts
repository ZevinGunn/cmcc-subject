import crypto from 'node:crypto'
import { once } from 'node:events'
import { Router, type Request, type Response, type NextFunction } from 'express'
import { findCurrentAdmin, getAdminByUsername } from '../services/adminAuthStore.js'
import { findCurrentUser } from '../services/userAuthStore.js'
import { getPublicLink } from '../services/publicLinksStore.js'
import { getAccountById, listAccountSummaries } from '../services/accountsStore.js'
import { workspaceGateway, WorkspaceError, type WorkspaceGateway } from '../services/workspace/gateway.js'
import { isPushPlusEnabled } from '../services/pushplus.js'
import { createCaptchaGrant } from '../services/workspace/captcha.js'
import { filterWorkspaceCapture, MAX_MOBILE_CAPTURE_BYTES } from '../../shared/workspaceCapture.js'
import { buildAccountCloudLink } from '../services/qqtSso.js'
import { YunpanAuthenticationExpired, YunpanTicketPermissionDenied } from '../services/yunpan10086.js'
import { getPanelLogs, isPanelLogSlug } from '../services/activityLogs.js'
import { logEvent } from '../services/logStore.js'
import { withKeyLock } from '../services/taskGuards.js'

type Dependencies = {
  identity: (req: Request) => Promise<string>
  directoryAdmin: typeof findCurrentAdmin
  adminUsername: (req: Request) => Promise<string>
  publicActor: (req: Request) => Promise<{ owner: string; username: string } | null>
  candidates: () => Promise<unknown[]>
  snapshot: (id: string) => Promise<{ sourceId: string; phone: string; cookie: string }>
  checkSource: (id: string) => Promise<void>
  notificationsEnabled: () => boolean
}
const defaults: Dependencies = {
  directoryAdmin: findCurrentAdmin,
  notificationsEnabled: isPushPlusEnabled,
  async identity(req) {
    const admin = await findCurrentAdmin(req)
    if (admin && !admin.id.startsWith('portal:')) return admin.id
    const actor = await defaults.publicActor(req)
    if (!actor) throw new WorkspaceError('请先登录管理员账号或受控公开用户', 'SITE_LOGIN_REQUIRED', 401)
    return actor.owner
  },
  async adminUsername(req) {
    const admin = await findCurrentAdmin(req)
    if (admin && !admin.id.startsWith('portal:')) return admin.username
    const actor = await defaults.publicActor(req)
    if (!actor) throw new WorkspaceError('请先登录管理员账号或受控公开用户', 'SITE_LOGIN_REQUIRED', 401)
    return actor.username
  },
  async publicActor(req) {
    const user = await findCurrentUser(req)
    if (!user || user.username.trim().toLowerCase() !== 'zevingunn') return null
    const linkId = String(req.query.publicLinkId || req.query.link || '').trim()
    if (linkId !== COMMAND_PUBLIC_LINK_ID) return null
    const link = await getPublicLink(linkId)
    if (!link || link.usedByUserId !== user.id) return null
    const admin = await getAdminByUsername(COMMAND_PUBLIC_OWNER_USERNAME)
    if (!admin || admin.disabledAt) return null
    return { owner: admin.id, username: user.username }
  },
  async candidates() {
    return (await listAccountSummaries()).filter(a => a.hasCmccNativeAppCookie).map(a => ({ id: a.id, phoneMasked: a.phone?.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2') || '号码未识别' }))
  },
  async snapshot(id) {
    const account = await getAccountById(id)
    if (!account || account.disabledAt || !account.cmccNativeAppCookie || !/^1[3-9]\d{9}$/.test(account.phone)) throw new WorkspaceError('此账号没有可用的原生 App 凭据', 'SOURCE_UNAVAILABLE', 422)
    return { sourceId: id, phone: account.phone, cookie: account.cmccNativeAppCookie }
  },
  async checkSource(id) {
    const account = await getAccountById(id)
    if (!account || account.disabledAt || !account.cmccNativeAppCookie) throw new WorkspaceError('来源账号已删除、停用或撤销原生凭据，请重新关联', 'SOURCE_REVOKED', 403)
  },
}

const COMMAND_PUBLIC_LINK_ID = '9da856cb57ff'
const COMMAND_PUBLIC_OWNER_USERNAME = 'admin'
const COMMAND_MANAGER_USERNAMES = new Set(['admin', 'zevingunn'])

export const resolveWorkspaceIdentity = (req: Request) => defaults.identity(req)

export function createWorkspaceRouter(gateway: WorkspaceGateway = workspaceGateway, dependencies: Partial<Dependencies> = {}) {
  const deps = { ...defaults, ...dependencies }
  const router = Router()
  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store')
    if (req.header('x-workspace-client') !== '1') return next(new WorkspaceError('请从移动工作台操作', 'INVALID_CLIENT', 403))
    const origin = req.header('origin')
    if (origin) {
      try { if (new URL(origin).host !== req.header('host')) throw new Error() }
      catch { return next(new WorkspaceError('不允许此访问来源', 'INVALID_ORIGIN', 403)) }
    }
    void deps.identity(req).then(async owner => {
      res.locals.owner = owner
      res.locals.adminUsername = (await deps.adminUsername(req)).trim().toLowerCase()
      next()
    }).catch(next)
  })
  const wrap = (work: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => { void work(req, res).catch(next) }
  const identity = (value: unknown) => {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new WorkspaceError('记录标识无效', 'INVALID_INPUT', 400)
    return value
  }
  const checkAccount = async (owner: string, id: string) => {
    const value = await gateway.json(owner, 'GET', `/v1/accounts/${identity(id)}`)
    if (value.account.sourceId) await deps.checkSource(value.account.sourceId)
  }
  const allowedCampaignAccounts = async (owner: string, ids: unknown[]) => {
    const allowed: string[] = []
    let rejection: WorkspaceError | undefined
    for (let offset = 0; offset < ids.length; offset += 8) {
      const checked = await Promise.all(ids.slice(offset, offset + 8).map(async value => {
        const id = identity(value)
        try { await checkAccount(owner, id); return id }
        catch (error) {
          if (!(error instanceof WorkspaceError) || !['NOT_FOUND', 'ACCOUNT_DISABLED', 'SOURCE_REVOKED'].includes(error.code)) throw error
          rejection = error
        }
      }))
      for (const id of checked) if (id) allowed.push(id)
    }
    if (rejection && !allowed.length) throw rejection
    return allowed
  }
  const checkConversation = async (owner: string, id: string) => {
    const value = await gateway.json(owner, 'GET', `/v1/lingxi/conversations/${identity(id)}`)
    await checkAccount(owner, value.conversation.accountId)
  }
  const requireCommandManager = (res: Response) => {
    if (!COMMAND_MANAGER_USERNAMES.has(String(res.locals.adminUsername || '').trim().toLowerCase())) throw new WorkspaceError('当前用户没有口令任务权限', 'COMMANDS_FORBIDDEN', 403)
  }
  router.get('/status', wrap(async (_req, res) => {
    const canManageCommands = COMMAND_MANAGER_USERNAMES.has(String(res.locals.adminUsername || '').trim().toLowerCase())
    if (!gateway.enabled()) return res.json({ ok: true, data: { enabled: false, available: false, canManageCommands } })
    try { return res.json({ ok: true, data: { enabled: true, ...await gateway.json(res.locals.owner, 'GET', '/v1/status'), canManageCommands } }) }
    catch { return res.json({ ok: true, data: { enabled: true, available: false, canManageCommands } }) }
  }))
  router.get('/candidate-accounts', wrap(async (_req, res) => {
    if (!gateway.enabled()) throw new WorkspaceError('移动工作台当前未启用', 'WORKSPACE_DISABLED')
    res.json({ ok: true, data: { accounts: await deps.candidates() } })
  }))
  router.get('/cloud-drive', wrap(async (_req, res) => {
    const workspace = await gateway.json<{ accounts: Array<{ id: string; sourceId?: string; phoneMasked: string }> }>(res.locals.owner, 'GET', '/v1/accounts')
    const summaries = await listAccountSummaries({ includeDisabled: true })
    const accounts = await Promise.all(workspace.accounts.map(async account => {
      const matched = account.sourceId ? undefined : summaries.find(item => item.phoneMasked === account.phoneMasked)
      const source = account.sourceId ? await getAccountById(account.sourceId) : matched ? await getAccountById(matched.id) : null
      const session = source?.yunpanSession
      const sessionState = session
        ? session.invalidAt ? 'expired' : 'active'
        : 'missing'
      return {
        id: account.id,
        sourceId: account.sourceId || matched?.id,
        phoneMasked: account.phoneMasked,
        sessionState,
        sessionUpdatedAt: source?.yunpanSessionUpdatedAt,
        sessionCheckedAt: session?.checkedAt,
        sessionInvalidAt: session?.invalidAt,
        globalTokenAvailable: Boolean(source?.qqtAccessToken),
        cmccCookieAvailable: Boolean(source?.cookie),
      }
    }))
    res.json({ ok: true, data: {
      revision: 'caiyun-adapter-20261129',
      accounts,
      capabilities: ['session_status', 'official_entry', 'activity_directory', 'readonly_query'],
      activities: [
        { id: 'daily-signin', title: '每日签到与任务中心', kind: 'task', availability: 'ready' },
        { id: 'cloud-rewards', title: '云朵统计与待领奖品', kind: 'query', availability: 'ready' },
        { id: 'ai-activities', title: 'AI 活动与备份奖励', kind: 'task', availability: 'needs_ticket' },
        { id: 'wechat-signin', title: '微信签到、抽奖与备份翻倍', kind: 'task', availability: 'needs_ticket' },
        { id: 'mutual-assist', title: '邮箱互发与活动互助', kind: 'task', availability: 'needs_ticket' },
        { id: 'reward-center', title: '领奖专区与隐藏奖励', kind: 'query', availability: 'needs_ticket' },
        { id: 'mcloud-day', title: '移动云盘日与升级礼', kind: 'task', availability: 'needs_ticket' },
        { id: 'exchange-center', title: '兑换中心与定时抢兑', kind: 'exchange', availability: 'manual' },
        { id: 'migu-music', title: '咪咕音乐活动', kind: 'task', availability: 'needs_ticket' },
        { id: 'coc-activities', title: '中国移动 CoC 打卡与权益', kind: 'task', availability: 'needs_ticket' },
        { id: 'extended-activities', title: '灯谜、直播、云手机与抽抽乐', kind: 'task', availability: 'manual' },
      ],
    } })
  }))
  router.post('/cloud-drive/:id/link', wrap(async (req, res) => {
    const id = identity(req.params.id)
    const workspace = await gateway.json<{ account: { sourceId?: string; phoneMasked?: string } }>(res.locals.owner, 'GET', `/v1/accounts/${id}`)
    const summaries = await listAccountSummaries({ includeDisabled: true })
    const matched = workspace.account.sourceId ? undefined : summaries.find(item => item.phoneMasked === workspace.account.phoneMasked)
    const sourceId = workspace.account.sourceId || matched?.id
    if (!sourceId) throw new WorkspaceError('该工作台账号没有可用的云盘来源账号', 'SOURCE_UNAVAILABLE', 422)
    const source = await getAccountById(sourceId)
    if (!source || source.disabledAt || !source.yunpanSession && !source.qqtAccessToken) throw new WorkspaceError('云盘会话不可用，请先重新接入账号', 'YUNPAN_SESSION_REQUIRED', 409)
    const audit = { action: 'yunpan.sso_link.generate', accountId: sourceId, message: 'capp' }
    try {
      const data = await withKeyLock(`workspace-cloud-link:${sourceId}`, () => buildAccountCloudLink(source, 'capp'))
      await logEvent(audit).catch(() => undefined)
      res.json({ ok: true, data })
    } catch (error) {
      await logEvent({ ...audit, level: 'warn' }).catch(() => undefined)
      if (error instanceof YunpanAuthenticationExpired) throw new WorkspaceError('云盘会话已失效，请重新登录后再试', 'YUNPAN_SESSION_EXPIRED', 409)
      if (error instanceof YunpanTicketPermissionDenied) throw new WorkspaceError('当前云盘会话未获准签发该活动入口，请先刷新云盘会话或从官方云盘页面进入', 'YUNPAN_TICKET_PERMISSION', 409)
      throw error
    }
  }))
  router.post('/accounts/link', wrap(async (req, res) => {
    if (!gateway.enabled()) throw new WorkspaceError('移动工作台当前未启用', 'WORKSPACE_DISABLED')
    const snapshot = await deps.snapshot(identity(req.body?.sourceId))
    res.json({ ok: true, data: await gateway.json(res.locals.owner, 'POST', '/v1/accounts/link', snapshot) })
  }))
  for (const action of ['preview', 'import'] as const) {
    router.post(`/accounts/import-har${action === 'preview' ? '/preview' : ''}`, wrap(async (req, res) => {
      if (!gateway.enabled()) throw new WorkspaceError('移动工作台当前未启用', 'WORKSPACE_DISABLED')
      if (Buffer.byteLength(JSON.stringify(req.body?.capture) || '') > MAX_MOBILE_CAPTURE_BYTES) throw new WorkspaceError('登录记录超过 512 KB，请在浏览器重新选择 HAR 文件。', 'CAPTURE_TOO_LARGE', 413)
      let capture: unknown
      try { capture = filterWorkspaceCapture(req.body?.capture).capture }
      catch (error) { throw new WorkspaceError(error instanceof Error ? error.message : 'HAR 格式无效', 'INVALID_CAPTURE', 422) }
      const body: Record<string, unknown> = { capture }
      if (action === 'import') body.selectionId = identity(req.body?.selectionId)
      if (action === 'import' && req.body?.deferVerification === true) body.deferVerification = true
      if (action === 'import') {
        const global = await canManageDirectory(req, res)
        if (req.body?.syncModules === true && !global) {
          throw new WorkspaceError('全平台缓存更新仅限管理员操作', 'FORBIDDEN', 403)
        }
        if (global) body.syncModules = true
        if (!body.deferVerification && (global || req.body?.verifyMobileSession === true)) body.verifyMobileSession = true
      }
      res.json({ ok: true, data: await gateway.json(res.locals.owner, 'POST', `/v1/accounts/import-har${action === 'preview' ? '/preview' : ''}`, body) })
    }))
  }
  router.post('/auth/challenge', wrap(async (req, res) => {
    const phone = req.body?.phone, attemptId = identity(req.body?.attemptId)
    if (typeof phone !== 'string' || !/^1[3-9]\d{9}$/.test(phone)) throw new WorkspaceError('手机号无效', 'INVALID_INPUT', 400)
    await gateway.json(res.locals.owner, 'POST', '/v1/auth/challenge', { phone, attemptId })
    res.json({ ok: true, data: { resourceRoot: createCaptchaGrant(res.locals.owner) } })
  }))
  for (const action of ['sms', 'login'] as const) {
    router.post(`/auth/${action}`, wrap(async (req, res) => {
      const phone = req.body?.phone
      if (typeof phone !== 'string' || !/^1[3-9]\d{9}$/.test(phone)) throw new WorkspaceError('请输入正确的 11 位手机号', 'INVALID_INPUT', 400)
      const body: Record<string, unknown> = { phone }
      if (action === 'login') {
        if (typeof req.body.code !== 'string' || !/^\d{6}$/.test(req.body.code)) throw new WorkspaceError('请输入 6 位验证码', 'INVALID_INPUT', 400)
        body.code = req.body.code
        body.attemptId = identity(req.body.attemptId)
        if (await canManageDirectory(req, res)) body.syncModules = true
        if (req.body.sliderToken) {
          if (typeof req.body.sliderToken !== 'string' || req.body.sliderToken.length > 4096) throw new WorkspaceError('官方验证结果格式无效', 'INVALID_INPUT', 400)
          body.sliderToken = req.body.sliderToken
        }
      }
      res.json({ ok: true, data: await gateway.json(res.locals.owner, 'POST', `/v1/auth/${action}`, body) })
    }))
  }
  async function canManageDirectory(req: Request, res: Response) {
    const admin = res.locals.adminUsername === 'admin' ? await deps.directoryAdmin(req) : null
    return admin?.role === 'super_admin' && admin.username === 'admin' && admin.id === res.locals.owner && !admin.id.startsWith('portal:')
  }
  router.delete('/number-pool/:id', wrap(async (req, res) => {
    if (!req.get('origin') || ['cross-site', 'same-site'].includes(req.get('sec-fetch-site') || '') || !await canManageDirectory(req, res)) {
      throw new WorkspaceError('请从管理员账号中心删除账号', 'DIRECTORY_FORBIDDEN', 403)
    }
    const id = identity(req.params.id)
    const version = req.body?.version
    if (!/^[a-f0-9]{32}$/.test(id) || typeof version !== 'string' || !/^[a-f0-9]{32}$/.test(version)) {
      throw new WorkspaceError('账号信息不完整，请刷新目录后重试', 'INVALID_INPUT', 400)
    }
    const data = await gateway.json(res.locals.owner, 'DELETE', '/v1/admin-number-pool/' + id, { version })
    if (data?.removed !== true || data.id !== id) throw new WorkspaceError('删除结果待核对，请刷新账号目录', 'REMOVAL_UNCONFIRMED')
    res.json({ ok: true, data: { removed: true, id } })
  }))
  router.get('/activity-ledger', wrap(async (req, res) => {
    if (!await canManageDirectory(req, res)) {
      throw new WorkspaceError('仅账号中心管理员可查看活动记录', 'DIRECTORY_FORBIDDEN', 403)
    }
    const { slug = 'all', page = '1' } = req.query
    if (typeof slug !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(slug) ||
        typeof page !== 'string' || !/^[1-9][0-9]{0,4}$/.test(page)) {
      throw new WorkspaceError('活动或页码无效', 'INVALID_INPUT', 400)
    }
    res.json({ ok: true, data: await gateway.json(res.locals.owner, 'GET', `/v1/admin-activity-ledger/${slug}/${page}`) })
  }))
  router.get('/activity-logs', wrap(async (req, res) => {
    if (!await canManageDirectory(req, res)) {
      throw new WorkspaceError('仅账号中心管理员可查看逐号日志', 'DIRECTORY_FORBIDDEN', 403)
    }
    const { slug, page = '1', phone = '', day = '' } = req.query
    if (typeof slug !== 'string' || slug === 'all' || !/^[a-z][a-z0-9-]{0,47}$/.test(slug) ||
        typeof page !== 'string' || !/^[1-9][0-9]{0,4}$/.test(page) ||
        typeof phone !== 'string' || !/^[0-9]{0,4}$/.test(phone) ||
        typeof day !== 'string' || (day && (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) ||
          new Date(day).toISOString().slice(0, 10) !== day))) {
      throw new WorkspaceError('日志查询条件无效', 'INVALID_INPUT', 400)
    }
    if (isPanelLogSlug(slug)) {
      return res.json({ ok: true, data: await getPanelLogs(slug, phone, day, Number(page)) })
    }
    if (slug === 'commands') requireCommandManager(res)
    const route = `/v1/admin-activity-logs/${slug}/${page}/${day || 'any'}/${phone || 'any'}`
    res.json({ ok: true, data: await gateway.json(res.locals.owner, 'GET', route) })
  }))
  router.get('/number-pool', wrap(async (req, res) => {
    const full = await canManageDirectory(req, res)
    res.json({ ok: true, data: await gateway.json(res.locals.owner, 'GET', full ? '/v1/admin-number-pool' : '/v1/number-pool') })
  }))
  for (const route of ['/accounts', '/lingxi/conversations', '/lingxi/tasks'] as const) {
    router.get(route, wrap(async (_req, res) => { res.json({ ok: true, data: await gateway.json(res.locals.owner, 'GET', `/v1${route}`) }) }))
  }
  router.post('/accounts/:id/refresh', wrap(async (req, res) => {
    const id = identity(req.params.id)
    await checkAccount(res.locals.owner, id)
    const body: { verifyMobileSession?: boolean; revision?: number; syncModules?: true } = {}
    if (await canManageDirectory(req, res)) body.syncModules = true
    if (req.body?.verifyMobileSession === true) {
      if (!Number.isSafeInteger(req.body.revision) || req.body.revision < 1) throw new WorkspaceError('请核对最新的账号版本', 'INVALID_INPUT', 400)
      body.verifyMobileSession = true
      body.revision = req.body.revision
    }
    res.json({ ok: true, data: await gateway.json(res.locals.owner, 'POST', `/v1/accounts/${id}/refresh`, body) })
  }))
  router.delete('/accounts/:id', wrap(async (req, res) => {
    res.json({ ok: true, data: await gateway.json(res.locals.owner, 'DELETE', `/v1/accounts/${identity(req.params.id)}`) })
  }))
  for (const action of ['conversations', 'tasks'] as const) {
    router.post(`/lingxi/${action}`, wrap(async (req, res) => {
      const accountId = identity(req.body?.accountId)
      await checkAccount(res.locals.owner, accountId)
      const body = action === 'conversations' ? { accountId } : { accountId, message: req.body.message, runAt: req.body.runAt, intervalSeconds: req.body.intervalSeconds, count: req.body.count }
      if (action === 'tasks' && req.body.preparedConversationId !== undefined) Object.assign(body, { preparedConversationId: identity(req.body.preparedConversationId) })
      if (action === 'tasks') Object.assign(body, { sendWindowSeconds: req.body.sendWindowSeconds, maxAttempts: req.body.maxAttempts })
      res.json({ ok: true, data: await gateway.json(res.locals.owner, 'POST', `/v1/lingxi/${action}`, body) })
    }))
  }
  const planScope = (body: Record<string, unknown> | undefined) =>
    body && Object.prototype.hasOwnProperty.call(body, 'planId') ? { planId: body.planId } : {}
  router.get('/lingxi/campaign/accounts', wrap(async (_req, res) => {
    requireCommandManager(res)
    res.json({ ok: true, data: await gateway.json(res.locals.owner, 'GET', '/v1/lingxi/campaign/accounts') })
  }))
  router.get('/lingxi/campaign', wrap(async (req, res) => {
    requireCommandManager(res)
    if (req.query.view !== undefined) {
      // 固定内部只读路径，禁止把客户端 URL 或任意查询参数透传给本机网关。
      const query: Record<string, string> = {}
      for (const key of ['view', 'limit', 'cursor', 'accountId', 'planId', 'kind', 'runId', 'day', 'state']) {
        const value = req.query[key]
        if (value === undefined) continue
        if (typeof value !== 'string' || value.length > (key === 'cursor' ? 800 : 160)) {
          throw new WorkspaceError('记录查询参数无效', 'INVALID_INPUT', 400)
        }
        query[key] = value
      }
      const page = await gateway.json(res.locals.owner, 'POST', '/v1/lingxi/campaign/read', query)
      return res.json({ ok: true, data: { ...page, notificationsEnabled: deps.notificationsEnabled() } })
    }
    res.json({ ok: true, data: { ...await gateway.json(res.locals.owner, 'GET', '/v1/lingxi/campaign'), notificationsEnabled: deps.notificationsEnabled() } })
  }))
  router.post('/lingxi/campaign', wrap(async (req, res) => {
    requireCommandManager(res)
    if (!Array.isArray(req.body?.accountIds)) throw new WorkspaceError('请选择执行账号', 'INVALID_INPUT', 400)
    const allowed = await allowedCampaignAccounts(res.locals.owner, req.body.accountIds)
    const body = Object.fromEntries(['enabled', 'accountIds', 'weekdays', 'startTime', 'endTime', 'burstCount', 'name', 'planId', 'revision', 'runDate', 'intervalMs', 'phrase'].filter(key => Object.prototype.hasOwnProperty.call(req.body, key)).map(key => [key, req.body[key]]))
    const saved = await gateway.json(res.locals.owner, 'POST', '/v1/lingxi/campaign', { ...body, accountIds: allowed })
    res.json({ ok: true, data: { ...saved, removedAccounts: (saved.removedAccounts || 0) + req.body.accountIds.length - allowed.length } })
  }))
  router.post('/lingxi/campaign/enabled', wrap(async (req, res) => {
    requireCommandManager(res)
    if (typeof req.body?.enabled !== 'boolean') throw new WorkspaceError('请填写计划开关状态', 'INVALID_INPUT', 400)
    const scope = planScope(req.body)
    let allowed: string[] | undefined
    if (req.body.enabled) {
      const snapshot = await gateway.json<{ settings: { accountIds: string[] }; plans?: { planId: string; settings: { accountIds: string[] } }[] }>(res.locals.owner, 'GET', '/v1/lingxi/campaign')
      const id = scope.planId ?? 'weekly'
      const plan = snapshot.plans?.find(row => row.planId === id) || (id === 'weekly' ? { settings: snapshot.settings } : undefined)
      if (!plan) throw new WorkspaceError('计划不存在或无访问权限', 'NOT_FOUND', 404)
      allowed = await allowedCampaignAccounts(res.locals.owner, plan.settings.accountIds)
    }
    res.json({ ok: true, data: { ...await gateway.json(res.locals.owner, 'POST', '/v1/lingxi/campaign/enabled', {
      ...scope, enabled: req.body.enabled, ...(allowed ? { accountIds: allowed } : {}),
      ...(req.body.revision !== undefined ? { revision: req.body.revision } : {}),
    }), notificationsEnabled: deps.notificationsEnabled() } })
  }))
  router.post('/lingxi/campaign/phrase-for-date', wrap(async (req, res) => {
    requireCommandManager(res)
    const body = { date: req.body?.date, ...planScope(req.body) }
    res.json({ ok: true, data: await gateway.json(res.locals.owner, 'POST', '/v1/lingxi/campaign/phrase-for-date', body) })
  }))
  router.post('/lingxi/campaign/phrase', wrap(async (req, res) => {
    requireCommandManager(res)
    res.json({ ok: true, data: await gateway.json(res.locals.owner, 'POST', '/v1/lingxi/campaign/phrase', { date: req.body?.date, message: req.body?.message, ...planScope(req.body), ...(req.body?.revision !== undefined ? { revision: req.body.revision } : {}) }) })
  }))
  router.post('/lingxi/campaign/test', wrap(async (req, res) => {
    requireCommandManager(res)
    const accountId = identity(req.body?.accountId)
    await checkAccount(res.locals.owner, accountId)
    res.json({ ok: true, data: await gateway.json(res.locals.owner, 'POST', '/v1/lingxi/campaign/test', { accountId, message: req.body?.message }) })
  }))
  router.post('/lingxi/campaign/test-all', wrap(async (req, res) => {
    requireCommandManager(res)
    if (!deps.notificationsEnabled()) throw new WorkspaceError('请先在通知设置中启用 PushPlus，再进行一键测试', 'NOTIFICATION_DISABLED', 422)
    res.json({ ok: true, data: await gateway.json(res.locals.owner, 'POST', '/v1/lingxi/campaign/test-all', {
      ...planScope(req.body),
      ...Object.fromEntries(['phraseDate', 'phraseRevision', 'revision'].filter(k => req.body?.[k] !== undefined).map(k => [k, req.body[k]])),
    }) })
  }))
  router.post('/lingxi/campaign/test-notification', wrap(async (_req, res) => {
    requireCommandManager(res)
    if (!deps.notificationsEnabled()) throw new WorkspaceError('请先在通知设置中启用 PushPlus', 'NOTIFICATION_DISABLED', 422)
    res.json({ ok: true, data: await gateway.json(res.locals.owner, 'POST', '/v1/lingxi/campaign/test-notification', {}) })
  }))
  router.post('/lingxi/campaign/query-prizes', wrap(async (req, res) => {
    requireCommandManager(res)
    if (!deps.notificationsEnabled()) throw new WorkspaceError('请先在通知设置中启用 PushPlus', 'NOTIFICATION_DISABLED', 422)
    res.json({ ok: true, data: await gateway.json(res.locals.owner, 'POST', '/v1/lingxi/campaign/query-prizes', planScope(req.body)) })
  }))
  router.get('/lingxi/conversations/:id/messages', wrap(async (req, res) => {
    res.json({ ok: true, data: await gateway.json(res.locals.owner, 'GET', `/v1/lingxi/conversations/${identity(req.params.id)}/messages`) })
  }))
  router.post('/lingxi/conversations/:id/messages', wrap(async (req, res) => {
    const id = identity(req.params.id), owner = res.locals.owner
    if (typeof req.body?.message !== 'string' || !req.body.message.trim() || req.body.message.length > 2000 || typeof req.body.requestId !== 'string' || !/^[a-f0-9-]{16,64}$/.test(req.body.requestId)) throw new WorkspaceError('消息或请求标识无效', 'INVALID_INPUT', 400)
    await checkConversation(owner, id)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 150000)
    const abort = () => controller.abort()
    res.once('close', abort)
    try {
      const response = await gateway.stream(owner, `/v1/lingxi/conversations/${id}/messages`, { message: req.body.message, requestId: req.body.requestId }, controller.signal)
      res.status(200).set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no', 'Cache-Control': 'no-store, no-transform' })
      res.flushHeaders()
      const reader = response.body!.getReader()
      try {
        while (!controller.signal.aborted) {
          const { value, done } = await reader.read()
          if (done) break
          if (!res.write(Buffer.from(value))) await once(res, 'drain', { signal: controller.signal })
        }
      } finally { await reader.cancel().catch(() => undefined) }
      res.end()
    } catch (error) {
      if (res.headersSent) {
        if (!res.destroyed) res.end(`data: ${JSON.stringify({ type: 'error', code: 'STREAM_INTERRUPTED', message: '连接已中断，请核对记录；收到的内容已保留' })}\n\n`)
      } else throw error
    } finally { clearTimeout(timer); res.off('close', abort) }
  }))
  for (const action of ['conversations', 'tasks'] as const) {
    router.post(`/lingxi/${action}/:id/stop`, wrap(async (req, res) => {
      res.json({ ok: true, data: await gateway.json(res.locals.owner, 'POST', `/v1/lingxi/${action}/${identity(req.params.id)}/stop`, {}) })
    }))
  }
  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const known = error instanceof WorkspaceError
    res.status(known ? error.status : 503).json({ ok: false, message: known ? error.message : '移动工作台暂不可用，请稍后重试', errorCode: known ? error.code : 'WORKSPACE_UNAVAILABLE', requestId: crypto.randomUUID() })
  })
  return router
}
export default createWorkspaceRouter()
