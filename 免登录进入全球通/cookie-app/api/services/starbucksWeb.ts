import crypto from 'node:crypto'
import { StarbucksError } from './starbucksError.js'
import { createStarbucksSigningKey, loadStarbucksProtocol, normalizeStarbucksCoupons, type StarbucksSession } from './starbucksProtocol.js'

type Json = Record<string, any>
export class StarbucksWebClient {
  constructor(readonly transport: typeof fetch = fetch) {}
  private async json(url: string, init: RequestInit): Promise<{ body: Json; headers: Headers }> {
    let response: Response
    try { response = await this.transport(url, { ...init, signal: AbortSignal.timeout(35000), redirect: 'error' }) }
    catch { throw new StarbucksError('星巴克接口连接失败或超时，请稍后重试', 502, 'UPSTREAM_NETWORK') }
    if (response.status === 401) throw new StarbucksError('星巴克登录已失效，请重新扫码登录', 401, 'SESSION_EXPIRED')
    if (response.status === 469) throw new StarbucksError('星巴克安全校验未通过，请在官方 App 中完成验证后重试', 403, 'UPSTREAM_SECURITY_CHECK_REQUIRED')
    let body: Json
    try { body = await response.json() } catch { throw new StarbucksError('星巴克接口返回了无法解析的响应', 502, 'UPSTREAM_FORMAT') }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new StarbucksError('星巴克接口响应结构异常', 502, 'UPSTREAM_FORMAT')
    const code = String(body.code ?? body.error?.code ?? '')
    if (code === '469') throw new StarbucksError('星巴克安全校验未通过，请在官方 App 中完成验证后重试', 403, 'UPSTREAM_SECURITY_CHECK_REQUIRED')
    if (!response.ok || (code && !['0', '200'].includes(code))) throw new StarbucksError('星巴克接口请求未成功，请稍后重试', response.status === 429 ? 429 : 502, 'UPSTREAM_REJECTED')
    return { body, headers: response.headers }
  }
  private webHeaders(): Record<string, string> {
    return { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0',
      'x-msr-version': '2', Origin: 'https://www.starbucks.com.cn', Referer: 'https://www.starbucks.com.cn/account/' }
  }
  async exchangeCode(code: string): Promise<{ session: StarbucksSession; phone: string }> {
    const exchanged = await this.json('https://auth.starbucks.com.cn/web/login/oauth/access_token', {
      method: 'POST', headers: this.webHeaders(), body: JSON.stringify({ remember_me: false, code, grant_type: 'authorization_code' }),
    })
    let token = exchanged.body.access_token || exchanged.body.token
    const sid = exchanged.headers.getSetCookie().map(cookie => cookie.match(/^sid=([^;]+)/i)?.[1]).find(Boolean)
    if (sid) {
      try { token = decodeURIComponent(sid) } catch { throw new StarbucksError('星巴克登录凭证格式异常', 502) }
    }
    if (typeof token !== 'string' || !token || /[\r\n;]/.test(token)) throw new StarbucksError('扫码登录未返回有效凭证，请重新扫码', 502)
    const session: StarbucksSession = { access_token: token, source: 'web' }
    // A verified phone is required to merge with an existing account. Never trust a browser-supplied phone.
    const headers = { ...this.webHeaders(), Cookie: `sid=${token}`, 'X-API-Version': '2.0', 'x-source-code': 'WEB', appKey: '8c2efe7006da1b98b5cf631e4791f2f5' }
    for (const [method, endpoint] of [['GET', '/api/account/detail'], ['POST', '/api/v2/customers/detail']]) {
      try {
        const profile = await this.json(`https://profile.starbucks.com.cn${endpoint}`, { method, headers, ...(method === 'POST' ? { body: '{}' } : {}) })
        const phone = findStarbucksPhone(profile.body)
        if (phone) return { session, phone }
      } catch (error) { if (error instanceof StarbucksError && error.code === 'SESSION_EXPIRED') throw error }
    }
    throw new StarbucksError('扫码已确认，但未能读取账号手机号，请重新扫码；未保存不明身份的账号', 502, 'PROFILE_UNAVAILABLE')
  }
  async coupons(session: StarbucksSession) {
    const nonce = Date.now(), endpoint = '/bff2/user/coupon/list'
    const appid = process.env.SBUX_APPID || '859977c6f22b4f9ce98d4b02d031b4a8'
    const version = process.env.SBUX_APP_VER || '10.33.0', channel = process.env.SBUX_CHANNEL || '02103300'
    const query = new URLSearchParams({ appid, timestamp: String(nonce) }).toString()
    const plain = JSON.stringify({ base: { adCode: '', birthday: '', memberLevel: 'WELCOME' }, params: { scene: 'ME', channel: 'ALL' } })
    const signerUrl = process.env.STARBUCKS_SIGNER_URL || process.env.SBUX_SIGNER
    let signature: string
    if (signerUrl) {
      const target = new URL(signerUrl)
      if (target.protocol !== 'https:' && !(target.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname))) throw new StarbucksError('签名服务必须使用 HTTPS 或本机地址', 503, 'SIGNER_NOT_CONFIGURED')
      const signed = await this.json(target.href, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: `2#${channel}#${nonce}#${endpoint}#${query}#${plain}` }) })
      signature = signed.body.signature
      if (typeof signature !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature) || signature.length > 2048) throw new StarbucksError('签名服务返回无效签名', 502)
    } else {
      const config = loadStarbucksProtocol()
      signature = crypto.sign('sha256', Buffer.from(`2#${channel}#${nonce}#${endpoint}#${query}#${plain}`), createStarbucksSigningKey(config)).toString('base64')
    }
    const device = process.env.SBUX_DEVICE_ID || crypto.createHash('sha256').update(session.access_token).digest('hex').slice(0, 32)
    const headers: Record<string, string> = { ...this.webHeaders(), 'Content-Type': 'application/json; charset=utf-8',
      'User-Agent': `com.starbucks.cn/${version}`, lang: 'zh_CN', 'x-app-version': version, 'x-phone-type': 'ANDROID',
      'x-language-type': 'zh_CN', 'x-member-level': 'WELCOME', 'x-experience-level': 'WELCOME', 'x-device-id': device,
      'x-bs-device-id': process.env.SBUX_BS_DEVICE_ID || device, 'sm-token': '',
      'x-signature': `version=2,channel=${channel},nonce=${nonce},sign=${signature}`, Authorization: `Bearer ${session.access_token}` }
    const response = await this.json(`https://bff.starbucks.com.cn${endpoint}?${query}`, { method: 'POST', headers, body: plain })
    if (!Array.isArray(response.body.data?.couponList)) throw new StarbucksError('卡券列表响应结构已变更，请更新协议', 502, 'UPSTREAM_FORMAT')
    return normalizeStarbucksCoupons(response.body.data.couponList)
  }
}
export function findStarbucksPhone(profile: unknown, depth = 0): string {
  if (!profile || typeof profile !== 'object' || depth > 15) return ''
  for (const [name, field] of Object.entries(profile)) {
    if (/^(cellphone|phone|mobile|phonenumber|mobilephone|phone_number)$/i.test(name) && typeof field === 'string' && /^1\d{10}$/.test(field.trim())) return field.trim()
    const nested = findStarbucksPhone(field, depth + 1)
    if (nested) return nested
  }
  return ''
}
