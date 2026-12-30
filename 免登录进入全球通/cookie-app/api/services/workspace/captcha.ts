import crypto from 'node:crypto'
import { Router, type Request, type Response } from 'express'
import { workspaceGateway, WorkspaceError, type WorkspaceGateway } from './gateway.js'
import { captchaDocument } from './captchaDocument.js'

const grants = new Map<string, { owner: string; expiresAt: number; requests: number }>()
export function createCaptchaGrant(owner: string) {
  for (const [id, grant] of grants) if (grant.expiresAt < Date.now()) grants.delete(id)
  if (grants.size >= 100) throw new WorkspaceError('验证请求过多，请稍后重试', 'BUSY', 429)
  const id = crypto.randomBytes(32).toString('hex')
  grants.set(id, { owner, expiresAt: Date.now() + 10 * 60000, requests: 0 })
  return `/api/workspace-captcha/${id}/`
}

export function createCaptchaRouter(gateway: WorkspaceGateway = workspaceGateway) {
  const router = Router()
  router.all('/:grant/*', (req: Request, res: Response) => {
    const run = async () => {
      const grant = grants.get(String(req.params.grant))
      if (!gateway.enabled() || !grant || grant.expiresAt < Date.now() || ++grant.requests > 500) throw new WorkspaceError('验证页面已过期，请重新打开', 'CHALLENGE_EXPIRED', 403)
      const resource = String(req.params[0] || '')
      if (resource === 'frame') {
        const nonce = req.query.nonce, origin = req.query.origin
        let parsed: URL | undefined
        try { if (typeof origin === 'string') parsed = new URL(origin) } catch { /* 统一拒绝无效来源 */ }
        if (req.method !== 'GET' || typeof nonce !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(nonce) || !parsed || parsed.origin !== origin || !['http:', 'https:'].includes(parsed.protocol) || parsed.host !== req.get('host')) throw new WorkspaceError('验证页面参数无效', 'INVALID_CHALLENGE', 400)
        const { html, policy } = captchaDocument(parsed.origin, `/api/workspace-captcha/${String(req.params.grant)}/`, nonce)
        // HTTP sandbox 同样约束直接打开的页面，第三方脚本不能取得本站同源权限。
        res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': `${policy}; sandbox allow-scripts; frame-ancestors 'self'`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }).send(html)
        return
      }
      const query = req.originalUrl.split('?').slice(1).join('?')
      const headers: Record<string, string> = {}
      for (const key of ['User-Agent', 'Content-Type', 'Accept', 'appId', 'param']) if (req.header(key)) headers[key] = req.header(key)!
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
      const value = await gateway.json(grant.owner, 'POST', '/v1/captcha/proxy', { resource, query, method: req.method, headers, body: raw.toString('base64') })
      res.status(value.status).set({ 'Content-Type': value.contentType, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Access-Control-Allow-Origin': '*' }).send(Buffer.from(value.body, 'base64'))
    }
    void run().catch(error => { res.status(error instanceof WorkspaceError ? error.status : 502).json({ ok: false, message: error instanceof WorkspaceError ? error.message : '官方验证资源暂不可用' }) })
  })
  return router
}
