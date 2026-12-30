import { isQqtTokenAuthenticated, requestQqtLoginStatus } from './qqtLoginStatus.js'
import crypto from 'node:crypto'
import { httpsRequestText } from './cmccHttp.js'
import { issueYunpanBusinessTicket, isRetryableYunpanNetworkError, YunpanAuthenticationExpired, YunpanTicketPermissionDenied } from './yunpan10086.js'
import { getAccountById, setAccountQqtToken, setAccountCookie, setAccountActivationInfo, touchAccountQqtTokenCheckedAt, recordAccountYunpanVerification } from './accountsStore.js'
import type { AccountRecord, YunpanSessionRecord } from './accountsStore.js'

export type YunpanDestination = 'global' | 'cloudphone' | 'capp'
export type YunpanQqtTarget = 'zone' | 'xingdong'

const QQT_QQT_SSO = 'https://qqt.cmicrwx.cn/2016tyjf/xhmqqthy/new/ssoTokenLogin.action'
const QQT_ZONE_BACK_URL = 'https://qqt.cmicrwx.cn/2016tyjf/xhmqqthy/res/wap/index2.html?sspId=75983'
const QQT_XINGDONG_BACK_URL = 'https://qqt.cmicrwx.cn/2016tyjf/xdractivity?sspId=66050'

function qqtBackUrl(target: YunpanQqtTarget): string {
  return target === 'zone' ? QQT_ZONE_BACK_URL : QQT_XINGDONG_BACK_URL
}

export function buildYunpanQqtUrl(ticket: string, target: YunpanQqtTarget): string {
  if (!ticket || /[\r\n;]/.test(ticket)) throw new Error('全球通票据无效')
  const url = new URL(QQT_QQT_SSO)
  url.search = new URLSearchParams({ token: ticket, targetSourceId: '001191', enableShare: '1', backUrl: qqtBackUrl(target) }).toString()
  return url.toString()
}

export function buildYunpanGlobalUrl(ticket: string, campaign = '66050'): string {
  if (!/^\d{3,12}$/.test(campaign)) throw new Error('全球通活动编号无效')
  const url = new URL(QQT_QQT_SSO)
  url.search = new URLSearchParams({ token: ticket, targetSourceId: '001191', enableShare: '1',
    backUrl: `https://qqt.cmicrwx.cn/2016tyjf/xdractivity?sspId=${campaign}` }).toString()
  return url.toString()
}

export function cloudPhoneRequestHeaders(token = '', now = Date.now()) {
  const date = new Date(now)
  const timestamp = [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((v, i) => i ? String(v).padStart(2, '0') : String(v)).join('')
  const requestId = timestamp + crypto.randomBytes(4).toString('hex')
  const appId = '3099801'
  const sign = crypto.createHash('md5').update(requestId + appId + token + 'esdkabncgfsfkmlondn' + now).digest('hex')
  return { 'Content-Type': 'application/json; charset=utf-8', Accept: 'application/json',
    Origin: 'https://cloud.139.com', Referer: 'https://cloud.139.com/', appId, requestId, sign, token,
    timestamp: String(now), platform: 'h5', 'x-channelSrc': '02040',
    'x-kpcc-clientid': 'X3qUAu6hA1yO6CegzcMSrQJknuZ7aEs1',
    'x-kpcc-clientkey': 'AqXZ3iQtf713yN70ydXRZkCkxdeGo3jo' }
}

async function cloudPhoneRequest(path: string, body: unknown, token = '') {
  const res = await httpsRequestText({ url: `https://cloud.139.com/uniphone${path}`, method: 'POST',
    headers: cloudPhoneRequestHeaders(token), body: JSON.stringify(body), timeoutMs: 15000 })
  let data: { header?: { status?: string }; data?: { token?: string; tmpToken?: string } }
  try { data = JSON.parse(res.bodyText) } catch { throw new Error('云手机返回非 JSON 响应') }
  console.info('[yunpan-cloud]', JSON.stringify({ path, httpStatus: res.statusCode, businessStatus: data.header?.status }))
  if (res.statusCode !== 200 || String(data.header?.status) !== '200') throw new Error('云手机换票失败，请重新登录或稍后重试')
  return data.data || {}
}

export async function buildYunpanBusinessLink(session: YunpanSessionRecord, target: YunpanDestination, campaign?: string, onAuthenticated?: () => Promise<void>) {
  // 001003 is the cloud service audience used by the current official QQT
  // SSO flow.  001191 belongs to the subsequent QQT URL, not this request.
  const ticket = await issueYunpanBusinessTicket(session, target === 'global' ? '001003' : '001216')
  await onAuthenticated?.()
  if (target !== 'global') return buildCloudBusinessLink(ticket, target)
  return { ssoUrl: buildYunpanGlobalUrl(ticket, campaign), source: 'fresh-yunpan-sso', generatedAt: new Date().toISOString(), target }
}

export async function buildYunpanQqtLink(
  session: YunpanSessionRecord,
  target: YunpanQqtTarget,
  onAuthenticated?: () => Promise<void>,
) {
  const ticket = await issueYunpanBusinessTicket(session, '001003')
  await onAuthenticated?.()
  return {
    ssoUrl: buildYunpanQqtUrl(ticket, target),
    source: 'fresh-yunpan-sso',
    generatedAt: new Date().toISOString(),
    target,
  }
}

export async function buildAccountYunpanBusinessLink(rec: AccountRecord, target: YunpanDestination, campaign?: string) {
  if (rec.disabledAt || !rec.yunpanSession) throw new Error('请先完成云盘登录并启用账号')
  try {
    return await buildYunpanBusinessLink(rec.yunpanSession, target, campaign, () => recordAccountYunpanVerification(rec, true))
  } catch (error) {
    if (error instanceof YunpanAuthenticationExpired) await recordAccountYunpanVerification(rec, false)
    throw error
  }
}

export async function buildAccountYunpanQqtLink(rec: AccountRecord, target: YunpanQqtTarget) {
  if (rec.disabledAt || !rec.yunpanSession) throw new Error('请先完成云盘登录并启用账号')
  try {
    return await buildYunpanQqtLink(rec.yunpanSession, target, () => recordAccountYunpanVerification(rec, true))
  } catch (error) {
    if (error instanceof YunpanAuthenticationExpired) await recordAccountYunpanVerification(rec, false)
    throw error
  }
}

export async function buildCloudBusinessLink(ticket: string, target: 'cloudphone' | 'capp', channelSrc = '02207') {
  let url: string
  if (target === 'cloudphone') {
    url = 'https://cloud.139.com/#/?' + new URLSearchParams({ token: ticket, targetSourceId: '001216', loginType: '0', channelSrc })
  } else {
    const login = await cloudPhoneRequest('/user/tokenValidate', { token: ticket, version: '1.2', pintype: 5 })
    if (!login.token) throw new Error('云手机未返回业务 Token')
    const next = await cloudPhoneRequest('/user/getRcsToken', { targetSourceId: '001304', token: login.token }, login.token)
    if (typeof next.tmpToken !== 'string' || !next.tmpToken) throw new Error('云应用未返回临时票据')
    url = 'https://capp.139.com/#/?' + new URLSearchParams({ i: 'DYFvhV8fncc=', token: next.tmpToken, targetSourceId: '001304' })
  }
  return { ssoUrl: url, source: 'fresh-yunpan-sso', generatedAt: new Date().toISOString(), target }
}

let activeBrowsers = 0
export class YunpanGlobalLoginUnconfirmed extends Error {
  constructor() { super('全球通未确认登录，票据可能已失效，请重新登录或重试'); this.name = 'YunpanGlobalLoginUnconfirmed' }
}

function sanitizeSsoError(error: unknown): { name: string; message: string } {
  const name = error instanceof Error && error.name ? error.name : 'UnknownError'
  let message = error instanceof Error ? error.message : String(error)
  // Upstream errors can echo the complete navigation URL. Keep diagnostics
  // useful without persisting SSO tickets or other query credentials.
  message = message
    .replace(/https?:\/\/[^\s)]+/gi, (value) => {
      try {
        const url = new URL(value)
        for (const key of ['token', 'netToken', 'ssoToken', 'access_token', 'ticket']) {
          if (url.searchParams.has(key)) url.searchParams.set(key, '[redacted]')
        }
        return url.toString()
      } catch {
        return '[redacted-url]'
      }
    })
    .replace(/(token|netToken|ssoToken|access_token|ticket)=([^&\s]+)/gi, '$1=[redacted]')
  return { name, message: message.slice(0, 500) }
}
function mergeQqtCookieJar(jar: Map<string, string>, response: { headers: Record<string, string | string[] | undefined> }) {
  const raw = response.headers['set-cookie']
  for (const line of Array.isArray(raw) ? raw : raw ? [raw] : []) {
    const pair = line.split(';', 1)[0]
    const index = pair.indexOf('=')
    if (index <= 0) continue
    const name = pair.slice(0, index).trim()
    const value = pair.slice(index + 1).trim()
    if (!/^[\w.-]+$/.test(name) || /[\r\n;]/.test(value)) continue
    if (value) jar.set(name, value)
    else jar.delete(name)
  }
}

function qqtCookieHeader(jar: Map<string, string>) {
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
}

function mergeCookieHeader(jar: Map<string, string>, cookieHeader: string | undefined) {
  if (!cookieHeader) return
  for (const part of cookieHeader.split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (/^[\w.-]+$/.test(name) && value) jar.set(name, value)
  }
}

function assertQqtNavigationUrl(value: string) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.hostname !== 'qqt.cmicrwx.cn' || url.port || url.username || url.password) {
    throw new Error('全球通 SSO 返回了非官方跳转地址')
  }
  return url.toString()
}

// The official SSO endpoint issues access_token on the first 302 response. A
// direct, cookie-preserving HTTP flow is more reliable for the PM2 service than
// launching a desktop Chrome process, while the final status endpoint still
// confirms the newly issued session.
export async function exchangeYunpanGlobalToken(
  session: YunpanSessionRecord,
  onAuthenticated?: () => Promise<void>,
  onQqtSessionCookie?: (cookie: string) => Promise<void> | void,
): Promise<string> {
  let phase = 'issue_ticket'
  try {
    const { ssoUrl } = await buildYunpanBusinessLink(session, 'global', undefined, onAuthenticated)
    phase = 'navigate_and_verify'
    const jar = new Map<string, string>()
    let url = assertQqtNavigationUrl(ssoUrl)
    for (let hop = 0; hop < 5; hop += 1) {
      const response = await httpsRequestText({ url, method: 'GET', headers: {
        ...(jar.size ? { Cookie: qqtCookieHeader(jar) } : {}),
        'Accept-Encoding': 'gzip, deflate',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'X-Requested-Source': 'com.chinamobile.mcloud',
        'X-Requested-with': 'cn.10086.mobileClouds',
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) MCloudApp/13.1.1 iPad AppLanguage/zh-CN',
      }, timeoutMs: 15000 })
      mergeQqtCookieJar(jar, response)
      mergeCookieHeader(jar, response.headers['cookie'] as string | undefined)
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        url = assertQqtNavigationUrl(new URL(String(response.headers.location), url).toString())
        continue
      }
      if (response.statusCode !== 200) throw new Error('全球通 SSO 页面访问失败')
      break
    }
    const token = jar.get('access_token')
    if (!token) throw new YunpanGlobalLoginUnconfirmed()
    const status = await requestQqtLoginStatus(qqtCookieHeader(jar))
    let payload: { status?: unknown } = {}
    try { payload = JSON.parse(status.bodyText) } catch { /* handled below */ }
    const success = status.statusCode === 200 && String(payload.status) === '1'
    console.info('[yunpan-global]', JSON.stringify({ success, freshContext: true, cookieNames: [...jar.keys()] }))
    if (!success) throw new YunpanGlobalLoginUnconfirmed()
    // The subsequent getCmpSSOTokenNew.action request depends on the complete
    // QQT session created by this navigation, including JSESSIONID and the
    // page cookies issued after access_token. Keep it encrypted at rest and
    // never expose it through account summaries or logs.
    await onQqtSessionCookie?.(qqtCookieHeader(jar))
    return token
  } catch (error) {
    console.warn('[yunpan-global]', JSON.stringify({ phase, ...sanitizeSsoError(error) }))
    if (error instanceof YunpanAuthenticationExpired || error instanceof YunpanTicketPermissionDenied) throw error
    if (error instanceof Error && error.message.startsWith('全球通未确认')) throw error
    if (error instanceof Error && error.message.startsWith('全球通 SSO')) throw error
    if (isRetryableYunpanNetworkError(error)) {
      const code = (error as { code?: unknown }).code
      if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
        throw new Error('云盘目标票据请求 DNS 解析失败，请稍后重试')
      }
      throw new Error('云盘目标票据请求网络暂不可用，请稍后重试')
    }
    throw new Error('全球通置换失败，请检查云盘会话和网络后重试')
  }
}

const inFlight = new Map<string, Promise<AccountRecord>>()

type GlobalTokenDependencies = {
  isAuthenticated?: (token: string) => Promise<boolean>
  exchangeYunpanGlobalToken: typeof exchangeYunpanGlobalToken
  recordAccountYunpanVerification: typeof recordAccountYunpanVerification
  setAccountQqtToken: typeof setAccountQqtToken
  touchAccountQqtTokenCheckedAt: typeof touchAccountQqtTokenCheckedAt
  getAccountById: typeof getAccountById
  setAccountCookie?: typeof setAccountCookie
  setAccountActivationInfo?: typeof setAccountActivationInfo
}

export async function ensureYunpanGlobalToken(rec: AccountRecord, force = false, dependencies: GlobalTokenDependencies = {
  exchangeYunpanGlobalToken, recordAccountYunpanVerification, setAccountQqtToken,
  touchAccountQqtTokenCheckedAt, getAccountById,
  setAccountCookie, setAccountActivationInfo,
  isAuthenticated: isQqtTokenAuthenticated,
}): Promise<AccountRecord> {
  if (rec.disabledAt) throw new Error('账号已禁用，请先启用账号')
  if (!rec.yunpanSession) return rec
  if (!force && rec.qqtAccessToken && rec.qqtAccessTokenCheckedAt &&
      Date.now() - new Date(rec.qqtAccessTokenCheckedAt).getTime() < 5 * 60 * 1000) return rec
  if (inFlight.has(rec.id)) return inFlight.get(rec.id)!
  const work = (async () => {
    // A verification window is not the token's lifetime. Keep independent
    // credentials even when cloud verification is stale or cloud has expired.
    if (!force && rec.qqtAccessToken && dependencies.isAuthenticated &&
        await dependencies.isAuthenticated(rec.qqtAccessToken)) {
      const current = await dependencies.getAccountById(rec.id)
      if (!current || current.disabledAt || current.qqtAccessToken !== rec.qqtAccessToken ||
          current.yunpanSession?.authorization !== rec.yunpanSession?.authorization ||
          current.yunpanSessionUpdatedAt !== rec.yunpanSessionUpdatedAt) {
        throw new Error('账号登录已变更，请重新操作')
      }
      return dependencies.touchAccountQqtTokenCheckedAt({ id: rec.id })
    }
    let token: string
    let qqtSessionCookie: string | undefined
    try {
      token = await dependencies.exchangeYunpanGlobalToken(
        rec.yunpanSession!,
        () => dependencies.recordAccountYunpanVerification(rec, true),
        cookie => { qqtSessionCookie = cookie },
      )
    } catch (error) {
      if (error instanceof YunpanAuthenticationExpired) await dependencies.recordAccountYunpanVerification(rec, false)
      throw error
    }
    const current = await dependencies.getAccountById(rec.id)
    if (!current || current.disabledAt || current.yunpanSession?.authorization !== rec.yunpanSession?.authorization ||
        current.yunpanSessionUpdatedAt !== rec.yunpanSessionUpdatedAt) {
      throw new Error('云盘登录已变更，未覆盖新的凭据，请重新操作')
    }
    await dependencies.setAccountQqtToken({ id: rec.id, qqtAccessToken: token, qqtSessionCookie })
    await dependencies.touchAccountQqtTokenCheckedAt({ id: rec.id })
    return (await dependencies.getAccountById(rec.id)) || { ...rec, qqtAccessToken: token }
  })()
  inFlight.set(rec.id, work)
  try { return await work } finally { inFlight.delete(rec.id) }
}
