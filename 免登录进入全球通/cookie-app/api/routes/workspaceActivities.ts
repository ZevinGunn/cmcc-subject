import fs from 'node:fs'
import path from 'node:path'
import { Router, type Request } from 'express'
import { resolveWorkspaceIdentity } from './workspace.js'
import { workspaceGateway, type WorkspaceGateway } from '../services/workspace/gateway.js'
import { getAccountById } from '../services/accountsStore.js'

type Settings = { enabled: boolean; port: number; serviceKey: string }
type Dependencies = {
  identity: (req: Request) => Promise<string>
  settings: () => Settings
  request: typeof fetch
  gateway: WorkspaceGateway
  sourceAvailable: (identity: string) => Promise<boolean>
}

const defaults: Dependencies = {
  identity: resolveWorkspaceIdentity,
  settings: () => JSON.parse(fs.readFileSync(path.resolve('.workspace/config.json'), 'utf8')),
  request: fetch,
  gateway: workspaceGateway,
  async sourceAvailable(identity) {
    const account = await getAccountById(identity)
    return Boolean(account && !account.disabledAt && account.cmccNativeAppCookie)
  },
}

export function createWorkspaceActivitiesRouter(overrides: Partial<Dependencies> = {}) {
  const deps = { ...defaults, ...overrides }, router = Router()
  router.use(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    try {
      let route = req.url, prefix = '/api/workspace/activities-app'
      const publicContext = route.match(/^\/public\/([a-f0-9]{12})(?=\/|\?|$)/)
      // 受控链接必须通过带有明确身份范围的路径进入，不能借查询参数取得管理员目录。
      if (req.query.publicLinkId !== undefined || req.query.link !== undefined) {
        return res.status(403).json({ error: '请使用专属链接中的活动入口' })
      }
      if (publicContext) {
        req.query.publicLinkId = publicContext[1]
        prefix += `/public/${publicContext[1]}`
        route = route.slice(publicContext[0].length) || '/'
      }
      const owner = await deps.identity(req)
      const origin = req.header('origin')
      if (origin && new URL(origin).host !== req.header('host')) return res.status(403).json({ error: '不允许此访问来源' })
      const settings = deps.settings()
      if (!settings.enabled || !Number.isInteger(settings.port) || settings.port < 1024 || settings.port > 65534 || settings.serviceKey.length < 32) return res.status(503).json({ error: '活动服务尚未启用' })
      if (!route.startsWith('/') || route.startsWith('//') || /[\\\r\n]/.test(route) || /%2f|%5c|%2e/i.test(route)) return res.status(400).json({ error: '活动请求路径无效' })
      const parsed = new URL(route, 'http://activities.local')
      if (parsed.origin !== 'http://activities.local') return res.status(400).json({ error: '活动请求路径无效' })
      let pathname: string
      try { pathname = decodeURIComponent(parsed.pathname) } catch { return res.sendStatus(400) }
      if (['/integration/sync', '/integration/activity-ledger', '/integration/recharge-window'].includes(pathname)) return res.sendStatus(403)
      const verificationForm = parsed.pathname.startsWith('/coupon-verification/') && req.is('application/x-www-form-urlencoded')
      if (!['GET', 'POST'].includes(req.method) || req.method === 'POST' && !req.is('application/json') && !verificationForm) return res.status(415).json({ error: '请使用受支持的 JSON 请求' })
      if (req.method === 'POST' && (!req.body || typeof req.body !== 'object' || Array.isArray(req.body))) return res.status(400).json({ error: '请求内容必须是对象' })
      if (verificationForm && Object.values(req.body).some(value => typeof value !== 'string')) return res.status(400).json({ error: '验证表单格式无效' })
      if (req.method === 'POST' && !parsed.pathname.startsWith('/integration/')) {
        const { accounts } = await deps.gateway.json<{ accounts: Array<{ sourceId?: string }> }>(owner, 'GET', '/v1/accounts')
        for (const account of accounts) if (account.sourceId && !await deps.sourceAvailable(account.sourceId)) return res.status(403).json({ error: '来源账号已撤销，请重新接入后再执行活动' })
      }
      const headers: Record<string, string> = {
        'X-Workspace-Service': settings.serviceKey, 'X-Workspace-Owner': owner,
        'X-Activities-Prefix': prefix, 'Accept': req.header('accept') || '*/*',
      }
      const cookies = String(req.header('cookie') || '').split(';').map(cookie => cookie.trim()).filter(cookie => /^lxact_[a-z0-9_]+=/.test(cookie))
      if (cookies.length) headers.Cookie = cookies.join('; ')
      if (req.header('x-csrf-token')) headers['X-CSRF-Token'] = req.header('x-csrf-token')!
      if (parsed.pathname.startsWith('/coupon-verification/')) {
        for (const name of ['User-Agent', 'appId', 'param']) if (req.header(name)) headers[name] = req.header(name)!
      }
      if (req.method === 'POST') headers['Content-Type'] = verificationForm ? 'application/x-www-form-urlencoded' : 'application/json'
      const upstream = await deps.request(`http://127.0.0.1:${settings.port + 1}${parsed.pathname}${parsed.search}`, {
        method: req.method, headers, redirect: 'manual', signal: AbortSignal.timeout(180000),
        body: req.method === 'POST' ? verificationForm ? new URLSearchParams(req.body).toString() : JSON.stringify(req.body) : undefined,
      })
      res.status(upstream.status)
      for (const header of ['content-type', 'content-security-policy', 'location', 'referrer-policy', 'x-content-type-options', 'x-activities-revision']) {
        const value = upstream.headers.get(header)
        if (value) res.setHeader(header, value)
      }
      for (const cookie of upstream.headers.getSetCookie()) res.appendHeader('Set-Cookie', cookie)
      const content = Buffer.from(await upstream.arrayBuffer())
      if (content.length > 8 * 1024 * 1024) return res.status(502).json({ error: '活动响应超过接收上限' })
      res.send(content)
    } catch (error: any) {
      const status = [401, 403, 404, 409, 422].includes(error?.status) ? error.status : 503
      res.status(status).json({ error: status === 503 ? '活动服务连接失败，请稍后刷新或检查服务状态' : error.message })
    }
  })
  return router
}

export default createWorkspaceActivitiesRouter()
