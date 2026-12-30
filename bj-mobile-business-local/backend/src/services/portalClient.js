import { randomBytes, randomUUID } from 'node:crypto'
import { config } from '../config.js'
import { logEvent } from '../utils/logger.js'
import { sanitizeExternalUrl } from '../utils/http.js'
import { ensureWafToken, requestInPortalBrowser } from './wafClient.js'
import {
  aesEcbEncrypt,
  createPortalKeyMaterial,
  decryptPortalBody,
  encryptPortalBody,
  encryptReplayVersion,
} from './cryptoService.js'

const pendingRequests = new Map()

function portalHeaders(session, extra = {}, refererPath = '/nwt/portal/packageQuery?ssotouch2017=0') {
  const traceId = randomUUID().replaceAll('-', '')
  const traceContext = randomBytes(16).toString('hex')
  const spanId = randomBytes(8).toString('hex')
  return {
    'User-Agent': config.userAgent,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Content-Type': 'application/json;charset=UTF-8',
    Origin: config.portalOrigin,
    Referer: new URL(refererPath, config.portalOrigin).toString(),
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
    ...(session.accessToken ? { Authorization: `bearer ${session.accessToken}` } : {}),
    traceId,
    traceContext,
    traceparent: `00-${traceContext}-${spanId}-01`,
    ...extra,
  }
}

function readWafTokenFromUrl(url) {
  try {
    const parsed = new URL(url)
    return parsed.searchParams.get('XEbtxIBt') || ''
  } catch {
    return ''
  }
}

export async function initPortalKey(session, { request = requestInPortalBrowser, prepare = ensureWafToken } = {}) {
  await logEvent('portal:key:init:start', {
    sessionId: session.id,
    hasWafToken: Boolean(session.wafToken),
  })
  if (!session.accessToken) {
    return { ok: false, message: '缺少门户 access_token，请先登录', errorCode: 'MISSING_ACCESS_TOKEN' }
  }
  const waf = await prepare(session)
  if (!waf.ok) return waf
  session.portalKey = ''
  session.dataToken = ''
  const res = await request(session, {
    url: `${config.portalOrigin}/nwt/portal-bff/api/keys/v1.0/get`,
    method: 'POST',
    headers: portalHeaders(session),
    data: '',
  })
  if (res.status >= 300 && res.status < 400) {
    return {
      ok: false,
      message: redirectMessage(res, '门户密钥接口', session),
      errorCode: 'PORTAL_REDIRECT',
      raw: redirectRaw(res, session),
      status: res.status,
    }
  }
  let raw
  try {
    raw = typeof res.data === 'string' ? JSON.parse(res.data) : res.data
  } catch {
    raw = res.data
  }

  if (res.status < 200 || res.status >= 300) {
    return { ok: false, status: res.status, raw, message: raw?.message || `门户密钥接口 HTTP ${res.status}`, errorCode: 'PORTAL_KEY_HTTP_ERROR' }
  }
  try {
    Object.assign(session, createPortalKeyMaterial(raw))
  } catch (error) {
    return { ok: false, status: res.status, raw, message: error.message, errorCode: 'PORTAL_KEY_INVALID' }
  }
  await logEvent('portal:key:init:done', {
    sessionId: session.id,
    status: res.status,
    hasPortalKey: Boolean(session.portalKey),
    hasDataToken: Boolean(session.dataToken),
    dataTokenLength: session.dataToken ? session.dataToken.length : 0,
  })

  return {
    ok: true,
    data: { ready: Boolean(session.portalKey), hasDataToken: Boolean(session.dataToken) },
    raw,
    message: session.portalKey ? '' : '初始化门户加密 key 失败',
  }
}

async function portalPost(session, path, data, options = {}) {
  return portalRequest(session, { method: 'POST', path, data, ...options })
}

async function portalGet(session, path, params = {}, clearQuery = {}, options = {}) {
  return portalRequest(session, { method: 'GET', path, params, clearQuery, ...options })
}

async function portalRequest(session, request) {
  const previous = pendingRequests.get(session.id) || Promise.resolve()
  const pending = previous.catch(() => null).then(() => performPortalRequest(session, request)).catch((error) => ({
    ok: false, status: 0, errorCode: error.code || 'PORTAL_REQUEST_FAILED', message: error.message,
    raw: error.raw || { error: error.message, code: error.code || 'PORTAL_REQUEST_FAILED', responseReceived: false },
  }))
  pendingRequests.set(session.id, pending)
  try { return await pending } finally {
    if (pendingRequests.get(session.id) === pending) pendingRequests.delete(session.id)
  }
}

async function performPortalRequest(session, request) {
  await logEvent('portal:request:start', {
    sessionId: session.id,
    method: request.method,
    path: request.path,
    hasPortalKey: Boolean(session.portalKey),
    hasWafToken: Boolean(session.wafToken),
  })
  const waf = await ensureWafToken(session)
  if (!waf.ok) return waf
  if (!session.portalKey || !session.dataToken) {
    const init = await initPortalKey(session)
    if (!init.ok) return init
  }
  // In particular, never replay commit/SMS requests after a redirect or timeout.
  return encryptedPortalRequest(session, request)
}

export async function executePortalActivityStep(session, step) {
  const method = String(step?.method || '').toUpperCase()
  if (!['GET', 'POST'].includes(method)) {
    return { ok: false, message: '活动配置仅支持 GET 或 POST 门户接口', errorCode: 'ACTIVITY_METHOD_NOT_ALLOWED' }
  }
  if (!/^\/portal-bff\/api\/[A-Za-z0-9._/-]+$/.test(step?.path || '')) {
    return { ok: false, message: '活动接口路径不在允许范围内', errorCode: 'ACTIVITY_PATH_NOT_ALLOWED' }
  }
  const refererPath = step?.refererPath || '/nwt/portal/packageQuery?ssotouch2017=0'
  if (!/^\/nwt\/portal\/[A-Za-z0-9._/?=&-]+$/.test(refererPath)) {
    return { ok: false, message: '活动来源页不在允许范围内', errorCode: 'ACTIVITY_REFERER_NOT_ALLOWED' }
  }
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(step.query || {})) {
    if (value !== undefined && value !== null && String(value) !== '') query.set(key, String(value))
  }
  if (method === 'GET') {
    return step.queryMode === 'clear'
      ? portalGet(session, step.path, {}, step.query || {}, { refererPath })
      : portalGet(session, step.path, step.query || {}, {}, { refererPath })
  }
  const path = query.size ? `${step.path}?${query.toString()}` : step.path
  return portalPost(session, path, step.emptyBody === true ? undefined : step.body || {}, { refererPath })
}

export function serializePortalQuery(query = {}) {
  return Object.entries(query)
    .filter(([, value]) => value !== undefined && value !== null && String(value) !== '')
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join('&')
}

function appendQuery(path, query = {}) {
  const serialized = serializePortalQuery(query)
  if (!serialized) return path
  return `${path}${path.includes('?') ? '&' : '?'}${serialized}`
}

async function encryptedPortalRequest(session, request) {
  let requestPath = appendQuery(request.path, request.clearQuery)
  if (request.method === 'GET') {
    const plainParams = serializePortalQuery(request.params)
    if (plainParams) {
      const encryptedParams = encodeURIComponent(aesEcbEncrypt(plainParams, session.portalKey))
      requestPath = `${requestPath}${requestPath.includes('?') ? '&' : '?'}p=${encryptedParams}`
    }
  }
  const url = `${config.portalOrigin}/nwt${requestPath}`
  const replayVersion = encryptReplayVersion(session.replayVersion++, session.portalKey)
  const res = await requestInPortalBrowser(session, {
    url,
    method: request.method,
    headers: portalHeaders(session, {
      'X-DATA-TOKEN': session.dataToken,
      'X-REPLAY-VERSION': replayVersion,
    }, request.refererPath),
    data: request.method === 'POST' && request.data !== undefined ? JSON.stringify(encryptPortalBody(request.data, session.portalKey)) : undefined,
  })
  if (res.status >= 300 && res.status < 400) {
    return {
      ok: false,
      data: null,
      raw: redirectRaw(res, session),
      status: res.status,
      message: redirectMessage(res, '门户接口', session),
      errorCode: 'PORTAL_REDIRECT',
    }
  }

  let raw = res.data
  let parsed = null
  try {
    parsed = decryptPortalBody(raw, session.portalKey)
  } catch {
    try {
      parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    } catch {
      return { ok: false, status: res.status, raw, message: '门户响应无法解密', errorCode: 'PORTAL_RESPONSE_DECRYPT_FAILED' }
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: res.status, raw: parsed ?? raw, message: '门户未返回有效业务响应', errorCode: 'PORTAL_RESPONSE_INVALID' }
  }
  return normalizePortalResponse(res, parsed)
}

export function normalizePortalResponse(res, parsed) {
  const success = res.status >= 200 && res.status < 300
  return {
    ok: success,
    data: parsed && Object.hasOwn(parsed, 'data') ? parsed.data : parsed,
    raw: parsed,
    status: res.status,
    message: parsed?.message || (success ? '' : `门户接口 HTTP ${res.status}`),
  }
}

function isWafRedirectLocation(location) {
  if (!location) return false
  try {
    const parsed = new URL(location)
    return parsed.origin === config.portalOrigin && parsed.pathname === '/'
  } catch {
    return false
  }
}

function redirectMessage(res, prefix, session) {
  const location = res.headers?.location
  if (res.status === 302 && isWafRedirectLocation(location)) {
    return `${prefix}返回 HTTP 302，门户要求重新验证会话，请重新登录`
  }
  return `${prefix} HTTP ${res.status}${location ? ` -> ${sanitizeExternalUrl(location)}` : ''}`
}

function redirectRaw(res, session) {
  const body = typeof res.data === 'string' ? res.data : JSON.stringify(res.data)
  return {
    status: res.status,
    location: res.headers?.location || '',
    hasWafToken: Boolean(session.wafToken),
    wafTokenLength: session.wafToken ? session.wafToken.length : 0,
    tokenInLocation: Boolean(readWafTokenFromUrl(res.headers?.location || '')),
    body: body?.slice?.(0, 1000) || '',
  }
}

export async function getOnlineUserInfo(session) {
  session.userInfo = null
  const result = await portalPost(session, '/portal-bff/api/accountsj/v1.0/getOnlineUserInfo', undefined)
  if (result.ok && result.raw?.success !== false && result.data && typeof result.data === 'object') {
    const data = result.data || {}
    session.userInfo = {
      mobile: data.mobile || data.phoneNum || data.phone || data.tel || '',
      brand: data.brand || data.brandName || '',
      raw: data,
    }
  }
  const authenticated = Boolean(session.userInfo?.mobile)
  return {
    ...result,
    ok: result.ok && authenticated,
    ...(!authenticated && result.ok ? {
      message: result.raw?.success === false ? result.message : '门户未返回已登录用户信息',
      errorCode: result.raw?.success === false ? result.raw?.code || 'PORTAL_LOGIN_REJECTED' : 'PORTAL_USER_INFO_INVALID',
    } : {}),
    data: session.userInfo,
  }
}

export async function queryPackage(session, options = '') {
  const pageVersion = typeof options === 'string' ? options : String(options?.pageVersion || '')
  const bgnMonth = normalizeMonthInput(typeof options === 'object' ? options?.bgnMonth : '')
  const endMonth = normalizeMonthInput(typeof options === 'object' ? options?.endMonth : '') || bgnMonth
  const payload = { pageVersion }
  if (bgnMonth) {
    payload.bgnMonth = bgnMonth
    payload.endMonth = endMonth
  }
  const result = await portalPost(session, '/portal-bff/api/packageQuery/v1.0/index', payload)
  if (!result.ok) return result
  return {
    ...result,
    data: normalizePackageData(result.data, pageVersion),
  }
}

export async function unsubscribePackage(session, business) {
  if (!session.userInfo) {
    const info = await getOnlineUserInfo(session)
    if (!info.ok) return info
  }
  const payload = buildUnsubscribePayload(session, business)
  if (!payload.field1) {
    return {
      ok: false,
      data: null,
      raw: { missing: 'field1' },
      status: 0,
      message: '当前业务缺少退订业务编码，请输入 ywCode/offerId 后再退订',
      errorCode: 'MISSING_UNSUBSCRIBE_CODE',
    }
  }
  await logEvent('portal:unsubscribe:payload', {
    sessionId: session.id,
    category: business?.category || '',
    name: business?.name || business?.ywName || business?.offerName || business?.busiName || '',
    hasPhoneNum: Boolean(payload.phoneNum),
    hasBrand: Boolean(payload.brand),
    businessCode: payload.field1,
  })
  const result = await portalPost(session, '/portal-bff/api/packageQuery/v1.0/unsubscribe', payload)
  return {
    ...result,
    data: normalizeUnsubscribeResult(result.data),
  }
}

export function buildUnsubscribePayload(session, business = {}) {
  const raw = business?.raw && typeof business.raw === 'object' ? business.raw : {}
  const businessCode =
    firstString(business, ['unsubscribeCode']) ||
    firstString(raw, ['ywCode', 'ywcode', 'offerId', 'offerid']) ||
    firstString(business, ['ywCode', 'ywcode', 'offerId', 'offerid', 'code'])
  return {
    phoneNum: firstString(business, ['phoneNum', 'mobile', 'phone']) || String(session?.userInfo?.mobile || '').trim(),
    brand: firstString(business, ['brand', 'brandName']) || session?.userInfo?.brand || '',
    field1: businessCode,
  }
}

export function normalizeUnsubscribeResult(data = {}) {
  const resultText = firstString(data, ['resMsg', 'message', 'desc', 'resType', 'code'])
  const success =
    data.success === true ||
    data.resType === 'success' ||
    data.result === 'success' ||
    data.code === '0000' ||
    data.code === 'bizSuccess'
  return {
    success,
    message: resultText || (success ? '退订成功' : '退订失败'),
    raw: data,
  }
}

export function normalizePackageData(data = {}, pageVersion = '') {
  const baseRaw = Array.isArray(data.ywztShowList) ? data.ywztShowList : []
  const packageRaw = Array.isArray(data.tcShowList) ? data.tcShowList : []
  const valueAddedRaw = Array.isArray(data.mwywList) ? data.mwywList : []
  return {
    raw: data,
    categories: {
      base: baseRaw.map((item, index) => normalizeBusinessItem(item, index, 'base', pageVersion)),
      package: packageRaw.map((item, index) => normalizeBusinessItem(item, index, 'package', pageVersion)),
      valueAdded: valueAddedRaw.map((item, index) => normalizeBusinessItem(item, index, 'valueAdded', pageVersion)),
    },
  }
}

function firstString(item, keys) {
  for (const key of keys) {
    const value = item?.[key]
    if (value !== undefined && value !== null && String(value).trim()) return String(value).trim()
  }
  return ''
}

function normalizeMonthInput(value) {
  const raw = String(value || '').trim()
  if (/^\d{4}-\d{2}$/.test(raw)) return raw
  if (/^\d{6}$/.test(raw)) return `${raw.slice(0, 4)}-${raw.slice(4, 6)}`
  return ''
}

function normalizeBusinessItem(item, index, category, pageVersion = '') {
  const isPackage = category === 'package'
  const isValueAdded = category === 'valueAdded'
  const name =
    firstString(
      item,
      isPackage
        ? ['offerName', 'ywName', 'productName', 'businessName', 'busiName', 'name', 'title', 'field0']
        : isValueAdded
        ? ['ywName', 'offerName', 'productName', 'businessName', 'busiName', 'name', 'title', 'field0']
        : ['busiName', 'ywName', 'offerName', 'productName', 'businessName', 'name', 'title', 'field0'],
    ) || `业务 ${index + 1}`
  const offerId = firstString(item, ['offerId', 'offerid'])
  const ywCode = firstString(item, ['ywCode', 'ywcode'])
  const unsubscribeCode = pageVersion === 'oldPage' && isValueAdded ? String(index + 1) : ywCode || offerId
  const effectiveDate = firstString(item, [
    'effectiveDate',
    'effectBeginTime',
    'dgDate',
    'validDate',
    'effTime',
    'startTime',
    'effectiveTime',
    'openTime',
    'field2',
  ])
  const expireDate = firstString(item, ['expireDate', 'effectEndTime', 'endTime', 'invalidDate'])
  const feeText = firstString(item, ['feeText', 'fee', 'price', 'charge', 'tariff', 'fy', 'ywms', 'offerRemark', 'field3'])
  return {
    id: `${category}-${index}`,
    category,
    originalIndex: index,
    field1: unsubscribeCode,
    unsubscribeCode,
    xh: firstString(item, ['xh']),
    name,
    effectiveDate: formatDate(effectiveDate),
    expireDate: formatDate(expireDate),
    feeText,
    statusText: firstString(item, ['busiState', 'state', 'status']),
    provider: firstString(item, ['tgs', 'provider', 'operator']),
    offerId,
    ywCode,
    code: ywCode || offerId,
    canUnsubscribe: true,
    raw: item,
  }
}

function formatDate(value) {
  if (!value) return ''
  const raw = String(value)
  if (/^\d{8}$/.test(raw)) return `${raw.slice(0, 4)}.${raw.slice(4, 6)}.${raw.slice(6, 8)}`
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10).replaceAll('-', '.')
  return raw.replaceAll('-', '.')
}
