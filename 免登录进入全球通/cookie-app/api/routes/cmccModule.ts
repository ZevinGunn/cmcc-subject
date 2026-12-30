import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import { Router } from 'express'
import { findCurrentAdmin } from '../services/adminAuthStore.js'

export const modulePrefix = '/api/modules/cmcc-1'

export function moduleRouter(identity = findCurrentAdmin, upstreamConfig?: { port: number; key: string }) {
  const router = Router()
  router.use(async (req, res) => {
    res.set('Cache-Control', 'no-store')
    res.set('X-Content-Type-Options', 'nosniff')
    res.set('Content-Security-Policy', "frame-ancestors 'self'; base-uri 'self'; object-src 'none'")
    const offline = () => {
      if (!res.headersSent) res.status(503).json({ error: '新版工作台暂时离线' })
      else res.destroy()
    }
    try {
      const admin = await identity(req)
      if (!admin || admin.id.startsWith('portal:') || admin.role !== 'super_admin' || admin.username !== 'admin') {
        return res.sendStatus(admin ? 403 : 401)
      }
      if (!['GET','HEAD','POST','PATCH','DELETE','PUT'].includes(req.method)) return res.sendStatus(405)
      let route: string
      try { route = decodeURIComponent(req.path) } catch { return res.sendStatus(400) }
      if (route === '/internal' || route.startsWith('/internal/')) return res.sendStatus(403)
      const origin = req.get('origin')
      if ((origin && new URL(origin).host !== req.get('host')) ||
          (!origin && !['GET','HEAD'].includes(req.method)) ||
          ['cross-site','same-site'].includes(req.get('sec-fetch-site') || '')) return res.sendStatus(403)
      if (!/^\/(?!\/)/.test(req.url) || /[\\\r\n]|%2f|%5c|%2e/i.test(req.path)) return res.sendStatus(400)
      const headers: Record<string,string> = {
        'X-Module-Key': upstreamConfig?.key ?? readFileSync('.workspace/cmcc-modules/gateway.key', 'utf8').trim(),
      }
      // 仅账号写入需要归属，禁止透传浏览器提供的同名头。
      if (req.method === 'POST' && ['/api/accounts/sms/login', '/api/accounts/import-har', '/api/logins/import-ios'].includes(route)) {
        headers['X-Module-Owner'] = admin.id
      }
      for (const name of ['content-type','content-length','accept','x-csrf-token','user-agent','appid','param']) {
        const header = req.get(name)
        if (header) headers[name] = header
      }
      headers.cookie = (req.get('cookie') || '').split(';').map(c => c.trim())
        .filter(c => /^cmcc1_[a-zA-Z0-9_-]+=/.test(c)).map(c => c.slice(6)).join('; ')
      const upstream = request({ hostname: '127.0.0.1', port: upstreamConfig?.port ?? 5586, method: req.method, path: req.url, headers }, response => {
        res.status(response.statusCode || 502)
        for (const name of ['content-type','content-disposition','referrer-policy','x-workspace-feature-disabled']) {
          const header = response.headers[name]
          if (header) res.setHeader(name, header)
        }
        if (response.headers.location?.startsWith(modulePrefix + '/')) res.location(response.headers.location)
        for (const cookie of response.headers['set-cookie'] || []) {
          const scoped = cookie.replace(/;\s*(?:Path|Domain)=[^;]*/gi, '')
          res.append('Set-Cookie', 'cmcc1_' + scoped + '; Path=' + modulePrefix + '; Secure; HttpOnly; SameSite=Strict')
        }
        response.on('error', offline).pipe(res)
      })
      upstream.setTimeout(180000, () => upstream.destroy())
      upstream.on('error', offline)
      res.on('close', () => upstream.destroy())
      req.pipe(upstream)
    } catch { offline() }
  })
  return router
}
