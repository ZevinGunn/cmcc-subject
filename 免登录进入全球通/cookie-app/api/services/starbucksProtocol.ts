import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { starbucksDeviceToken } from './starbucksDevice.js'
import type { StarbucksCoupon } from '../../shared/starbucks.js'
import { StarbucksError } from './starbucksError.js'

// 保留协议模块已有导出，跨入口的 instanceof 仍使用同一个类。
export { StarbucksError }

function securityCheckError() {
  return new StarbucksError('星巴克安全校验未通过，请通过星巴克官方 App 完成登录或验证；本工具暂时无法完成此请求。', 403, 'UPSTREAM_SECURITY_CHECK_REQUIRED')
}
export type StarbucksProtocolConfig = {
  APP_VERSION: string; CHANNEL: string
  AES_KEY_STR: string; AES_IV_STR: string
  RSA: Record<string, string>; DEVICE: Record<string, string>
  SIGNATURE_VERSION: 1
  LOGIN_AES_KEY: string; LOGIN_AES_IV: string
}
export type StarbucksSession = { access_token: string; customer_id?: string; source?: 'web'; device?: Record<string, string> }
export type StoredStarbucksCoupon = StarbucksCoupon & { code: string; shortCode: string }
export const LEGACY_VERSION = '10.26.0'
export const LEGACY_CHANNEL = '02102600'
type RequestIdentity = { version: string; channel: string }
const legacyIdentity: RequestIdentity = { version: LEGACY_VERSION, channel: LEGACY_CHANNEL }
type Json = Record<string, any>
export const protocolFile = () => process.env.STARBUCKS_PROTOCOL_FILE || path.resolve('data/starbucks/protocol.local')

function validateProtocol(config: StarbucksProtocolConfig) {
  if (config.SIGNATURE_VERSION === 1 && (Buffer.byteLength(config.LOGIN_AES_KEY || '') !== 32 || Buffer.byteLength(config.LOGIN_AES_IV || '') !== 16
    || config.CHANNEL !== '02' + config.APP_VERSION.split('.').map(v => v.padStart(2, '0')).join(''))) throw new Error('星巴克登录配置版本或密钥不一致')
  if (Buffer.byteLength(config.AES_KEY_STR || '') !== 32 || Buffer.byteLength(config.AES_IV_STR || '') !== 16
    || !config.CHANNEL || !config.DEVICE?.id
    || ['n', 'd', 'p', 'q', 'dp', 'dq', 'qinv'].some(key => !/^[0-9a-f]+$/i.test(config.RSA?.[key] || ''))) throw new Error('星巴克协议配置不完整')
}
export function loadStarbucksProtocol(): StarbucksProtocolConfig {
  try { const config = JSON.parse(fs.readFileSync(protocolFile(), 'utf8')); validateProtocol(config); return config }
  catch { throw new StarbucksError('星巴克协议尚未配置，请联系管理员导入参考脚本', 503, 'PROTOCOL_NOT_CONFIGURED') }
}
export function maskStarbucksValue(value: string, phone = false): string {
  if (phone) return value.replace(/^(\d{3})\d{4}(\d{4})$/, '$1****$2')
  return value.length > 8 ? `${value.slice(0, 4)}****${value.slice(-4)}` : '****'
}

export function normalizeStarbucksCoupons(list: unknown, now = Date.now()): StoredStarbucksCoupon[] {
  const coupons = new Map<string, StoredStarbucksCoupon>()
  function walk(items: unknown, depth = 0, inherited: Json = {}) {
    if (!Array.isArray(items)) return
    if (depth > 20) throw new StarbucksError('卡券嵌套层级异常，请更新协议', 502)
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const raw = item.couponEntity || {}, style = item.couponStyle || {}
      const entity = { ...inherited, ...raw }
      const code = String(raw.memberBenefitId || raw.shortCouponNo || '')
      const shortCode = String(raw.shortCouponNo || '')
      const id = String(raw.memberBenefitId || raw.shortCouponNo || raw.couponId || item.couponId
        || crypto.createHash('sha256').update(JSON.stringify(raw)).digest('hex'))
      const timestamp = Number(entity.expiredTimeStamp)
      const expiresAt = Number.isFinite(timestamp) && timestamp > 0 ? timestamp * (timestamp < 1e12 ? 1000 : 1) : null
      const rawStatus = String(entity.status || '').toUpperCase()
      const status = rawStatus === 'USED' ? 'used' : rawStatus === 'EXPIRED' ? 'expired'
        : rawStatus === 'AVAILABLE' ? expiresAt !== null && expiresAt <= now ? 'expired' : 'active' : 'unknown'
      if (item.couponEntity) coupons.set(id, {
        id: crypto.createHash('sha256').update(id).digest('hex'), title: String(entity.title || '未命名卡券'),
        status, expiresAt, expiryText: String(style.couponExpiryTimeStr || (entity.expiredDate ? `有效期至 ${entity.expiredDate}` : '')),
        code, shortCode, numberMasked: maskStarbucksValue(shortCode || code), codeAvailable: !!code,
        discountDesc: String(style.couponDiscountDesc || ''),
      })
      const { memberBenefitId: _code, shortCouponNo: _short, couponId: _id, ...metadata } = entity
      walk(item.couponSetList, depth + 1, metadata)
    }
  }
  walk(list)
  return [...coupons.values()]
}

export function createStarbucksSigningKey(config: StarbucksProtocolConfig) {
    const b64 = (hex: string) => Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex').toString('base64url')
    const r = config.RSA
    return crypto.createPrivateKey({ format: 'jwk', key: {
      kty: 'RSA', n: b64(r.n), e: 'AQAB', d: b64(r.d), p: b64(r.p), q: b64(r.q), dp: b64(r.dp), dq: b64(r.dq), qi: b64(r.qinv),
    } })
}

export class StarbucksClient {
  private key: crypto.KeyObject
  private verification?: Promise<string>
  constructor(readonly config: StarbucksProtocolConfig, readonly transport: typeof fetch = fetch, readonly deviceToken: () => Promise<string> = starbucksDeviceToken) {
    validateProtocol(config)
    if (!/^\d{1,2}\.\d{1,2}\.\d{1,2}$/.test(config.APP_VERSION) || config.SIGNATURE_VERSION !== 1
      || Buffer.byteLength(config.LOGIN_AES_KEY || '') !== 32 || Buffer.byteLength(config.LOGIN_AES_IV || '') !== 16) {
      throw new StarbucksError('请导入版本与 channel 一致的 v1 短信协议配置', 503, 'PROTOCOL_NOT_CONFIGURED')
    }
    config.DEVICE = { os_name: 'Android', language: 'zh', timezone: 'Asia/Shanghai', id: config.DEVICE.id, app_version: config.APP_VERSION }
    this.key = createStarbucksSigningKey(config)
  }
  encrypt(text: string) {
    const cipher = crypto.createCipheriv('aes-256-cbc', Buffer.from(this.config.AES_KEY_STR), Buffer.from(this.config.AES_IV_STR))
    return Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]).toString('base64')
  }
  decrypt(text: string) {
    const decipher = crypto.createDecipheriv('aes-256-cbc', Buffer.from(this.config.AES_KEY_STR), Buffer.from(this.config.AES_IV_STR))
    return Buffer.concat([decipher.update(Buffer.from(text, 'base64')), decipher.final()]).toString('utf8')
  }
  private decodeResponse(raw: string): Json {
    const candidates = [raw]
    try {
      const outer = Buffer.from(raw, 'base64').toString('utf8')
      if (outer && outer !== raw) candidates.push(outer)
    } catch {}
    for (const candidate of candidates) {
      try {
        const parsed = JSON.parse(candidate)
        if (parsed && typeof parsed === 'object') return parsed
      } catch {}
      try {
        const decrypted = this.decrypt(candidate)
        const parsed = JSON.parse(decrypted)
        if (parsed && typeof parsed === 'object') return parsed
      } catch {}
    }
    throw new StarbucksError('星巴克接口返回了无法解析的响应，请更新协议或重新从官方 App 登录', 502, 'UPSTREAM_FORMAT')
  }
  sign(nonce: number | string, endpoint: string, query: string, body: string, channel = this.config.CHANNEL) {
    return crypto.sign('sha256', Buffer.from(`1#${channel}#${nonce}#${endpoint}#${query}#${body}`), this.key).toString('base64')
  }
  async request(endpoint: string, body: Json, session?: StarbucksSession, query = '', extra: Record<string, string> = {}, identity: RequestIdentity = { version: this.config.APP_VERSION, channel: this.config.CHANNEL }) {
    const plain = JSON.stringify(body)
    const nonce = Array.from({ length: 32 }, () => '0123456789ABCDEFGHIJKLMNOPQRSTUVXYZabcdefghijklmnopqrstuvwxyz-._~'[crypto.randomInt(65)]).join('')
    query = [...new URLSearchParams(query)].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
    const login = endpoint === '/app-bff-api/login'
    let wireBody: string
    if (login) {
      const cipher = crypto.createCipheriv('aes-256-cbc', Buffer.from(this.config.LOGIN_AES_KEY!), Buffer.from(this.config.LOGIN_AES_IV!))
      const encoded = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]).toString('base64')
      const mime = encoded.match(/.{1,76}/g)!.join('\n') + '\n'
      wireBody = new URLSearchParams({ body: mime }).toString()
    } else wireBody = JSON.stringify({ encrypted: this.encrypt(plain) })
    const signature = this.sign(nonce, endpoint, query, login ? wireBody : plain, identity.channel)
    const headers: Record<string, string> = {
      Accept: 'application/json', 'X-API-Version': '2.0',
      'Content-Type': login ? 'application/x-www-form-urlencoded' : 'application/json; charset=utf-8',
      'User-Agent': `com.starbucks.cn/${identity.version}`, 'x-app-version': identity.version, 'x-phone-type': 'ANDROID',
      'x-device-id': this.config.DEVICE.id, 'x-language-type': 'zh_CN', lang: 'zh_CN', 'x-data-track': '2',
      'x-signature': `version=1,channel=${identity.channel},nonce=${nonce},sign=${signature}`,
      ...(identity.version === LEGACY_VERSION ? {} : { 'Sm-Token': await (this.verification ||= this.deviceToken()) }), ...extra,
    }
    if (session) headers.Authorization = `Bearer ${session.access_token}`
    let response: Response
    try {
      response = await this.transport(`https://bff.starbucks.com.cn${endpoint}${query ? `?${query}` : ''}`, {
        method: 'POST', headers,
        body: wireBody,
        signal: AbortSignal.timeout(25000), redirect: 'error',
      })
    } catch { throw new StarbucksError('星巴克接口连接失败或超时，请稍后重试', 502, 'UPSTREAM_NETWORK') }
    if (response.status === 401) throw new StarbucksError('星巴克登录已失效，请重新登录此账号', 401, 'SESSION_EXPIRED')
    if (response.status === 469) throw securityCheckError()
    if (response.status === 429) throw new StarbucksError('星巴克请求过于频繁，请稍后重试', 429, 'UPSTREAM_RATE_LIMITED')
    if ([404, 405].includes(response.status) && endpoint.endsWith('/login/access_token')) throw new StarbucksError('令牌交换入口不可用', 502, 'TOKEN_ROUTE_UNAVAILABLE')
    const raw = (await response.text()).trim()
    const data = this.decodeResponse(raw)
    const code = String(data?.code ?? '')
    if (code === '469') throw securityCheckError()
    if (code === '10000') throw new StarbucksError('星巴克系统暂时繁忙，请稍后重试', 503, 'UPSTREAM_BUSY')
    if (code === '429') throw new StarbucksError('星巴克请求过于频繁，请稍后重试', 429, 'UPSTREAM_RATE_LIMITED')
    if (endpoint === '/app-bff-api/login' && (code === '10005' || /^wrong captcha[.]?$/i.test(String(data.message ?? '').trim()))) throw new StarbucksError('验证码错误或已过期，请使用最新验证码', 400, 'INVALID_PIN')
    if (code === '81005') throw new StarbucksError('星巴克登录参数已变更，需要更新协议', 502, 'PROTOCOL_CHANGED')
    if (!response.ok || (code && !['0', '200'].includes(code))) {
      // Do not reflect raw responses: they may contain tokens, HTML or phone numbers.
      throw new StarbucksError(`星巴克接口请求未成功（HTTP ${response.status}${/^[\w-]{1,24}$/.test(code) ? `，业务码 ${code}` : ''}），请稍后重试`, 502, 'UPSTREAM_REJECTED')
    }
    return data
  }
  private async verifiedRequest(endpoint: string, body: Json, headers: Record<string, string> = {}, session?: StarbucksSession, identity?: RequestIdentity) {
    for (let attempt = 0; ; attempt++) {
      try { return await this.request(endpoint, body, session, '', headers, identity) }
      catch (error) {
        if (!(error instanceof StarbucksError) || attempt === 1) throw error
        if (error.code === 'UPSTREAM_SECURITY_CHECK_REQUIRED' && identity?.version !== LEGACY_VERSION) this.verification = undefined
        else if (['UPSTREAM_RATE_LIMITED', 'UPSTREAM_BUSY'].includes(error.code)) await new Promise(resolve => setTimeout(resolve, 2200))
        else throw error
      }
    }
  }
  async sms(phone: string) {
    const response = await this.verifiedRequest('/app-bff-api/sms/send', {
      device: { ...this.config.DEVICE, app_version: LEGACY_VERSION }, phoneNumber: phone, template: 'create-cn', token: '',
    }, {}, undefined, legacyIdentity)
    if (![0, 200, '0', '200'].includes(response.code)) throw new StarbucksError('短信接口未确认发送成功', 502, 'SMS_NOT_CONFIRMED')
  }
  async login(phone: string, pin: string): Promise<StarbucksSession> {
    const result = await this.verifiedRequest('/app-bff-api/login', { cellPhone: phone, pin, device: { ...this.config.DEVICE, app_version: LEGACY_VERSION } }, { loginType: 'PIN_CODE' }, undefined, legacyIdentity)
    const token = result.data?.token
    if (typeof token !== 'string' || !token) throw new StarbucksError('登录接口未返回授权码', 502, 'AUTH_CODE_MISSING')
    const accessToken = await this.exchangeToken(token)
    const session: StarbucksSession = { access_token: accessToken, device: { ...this.config.DEVICE } }
    try {
      const member = await this.request('/app-bff-api/auth/v2/user/detail', { adCode: '' }, session, '', { Accept: 'application/vnd.api+json' })
      const customerId = JSON.stringify(member).match(/MEM_[A-Za-z0-9]+/)?.[0]
      if (customerId) session.customer_id = customerId
    } catch (error) { if (error instanceof StarbucksError && error.code === 'SESSION_EXPIRED') throw error }
    return session
  }
  private async exchangeToken(code: string): Promise<string> {
    const currentIdentity = { version: this.config.APP_VERSION, channel: this.config.CHANNEL }
    const candidates = [
      { endpoint: '/app-bff-lgc/default/login/access_token', identity: legacyIdentity, device: false },
      { endpoint: '/app-bff-lgc/default/login/access_token', identity: legacyIdentity, device: true },
      { endpoint: '/app-bff-lgc/default/login/access_token', identity: currentIdentity, device: false },
      { endpoint: '/app-bff-api/default/login/access_token', identity: legacyIdentity, device: false },
    ]
    let lastError: unknown
    let securityError: StarbucksError | undefined
    for (const candidate of candidates) {
      try {
        const body: Json = { code, grant_type: 'authorization_code' }
        if (candidate.device) body.device = { ...this.config.DEVICE, app_version: candidate.identity.version }
        const result = await this.request(candidate.endpoint, body, undefined, '', { 'x-msr-version': '2' }, candidate.identity)
        const token = result.data?.access_token || result.access_token
        if (typeof token !== 'string' || !token) throw new StarbucksError('登录令牌交换失败', 502, 'TOKEN_EXCHANGE_FAILED')
        return token
      } catch (error) {
        if (!(error instanceof StarbucksError) || !['UPSTREAM_REJECTED', 'TOKEN_ROUTE_UNAVAILABLE', 'TOKEN_EXCHANGE_FAILED', 'UPSTREAM_SECURITY_CHECK_REQUIRED', 'PROTOCOL_CHANGED'].includes(error.code)) throw error
        lastError = error
        if (error.code === 'UPSTREAM_SECURITY_CHECK_REQUIRED') securityError = error
      }
    }
    // Preserve a gateway rejection instead of misreporting it as an incorrect SMS code.
    throw securityError || lastError
  }
  async coupons(session: StarbucksSession): Promise<StoredStarbucksCoupon[]> {
    const all = new Map<string, StoredStarbucksCoupon>()
    for (let page = 1; page <= 100; page++) {
      const result = await this.verifiedRequest('/bff2/user/coupon/list', {
        base: { memberLevel: '', adCode: '', birthday: '' }, params: { channel: 'ALL', pageNum: page, scene: 'ME' },
      }, {}, session)
      const data = result.data?.couponList ? result.data : result
      if (!data || !Array.isArray(data.couponList)) throw new StarbucksError('卡券列表响应结构已变更，请更新协议', 502)
      const coupons = normalizeStarbucksCoupons(data.couponList)
      const previous = all.size
      coupons.forEach(c => all.set(c.id, c))
      const expected = Number(data.couponNum)
      const hasCount = Number.isInteger(expected) && expected >= 0
      if (hasCount && all.size >= expected) return [...all.values()]
      if (!coupons.length || previous === all.size) {
        if (hasCount && all.size < expected) throw new StarbucksError('卡券数量不完整，请稍后刷新', 502, 'COUPONS_INCOMPLETE')
        return [...all.values()]
      }
      if (!hasCount && (data.hasNext === false || (Number(data.totalPages) > 0 && page >= Number(data.totalPages)))) return [...all.values()]
    }
    throw new StarbucksError('卡券分页超过保护上限，未将不完整结果当作成功，请联系管理员', 502)
  }
}
