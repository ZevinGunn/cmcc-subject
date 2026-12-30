import { chromium } from 'playwright'
import { config } from '../config.js'
import { getCookies, normalizeSameSite, setBrowserCookies } from '../utils/cookieJar.js'
import { logEvent } from '../utils/logger.js'
import { capturePortalSso, pagePath } from './portalSsoCapture.js'
import { launchStandardChrome } from './standardChrome.js'

const TOKEN_RE = /[?&]XEbtxIBt=([^&]+)/
const runtimes = new Map()
const starting = new Map()
const BROWSER_IDLE_MS = 5 * 60_000
const CHROME_CANDIDATES = [
  process.env.PLAYWRIGHT_CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
].filter(Boolean)

function browserHeaders() {
  return {
    'User-Agent': config.userAgent,
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  }
}

async function seedCookies(context, session) {
  const cookies = await getCookies(session.jar, config.backUrl)
  if (!cookies.length) return
  const browserCookies = cookies.map((cookie) => ({
      name: cookie.key,
      value: cookie.value,
      domain: cookie.hostOnly ? cookie.domain : `.${String(cookie.domain || 'service.bj.10086.cn').replace(/^\./, '')}`,
      path: cookie.path || '/',
      expires: cookie.expires instanceof Date ? Math.floor(cookie.expires.getTime() / 1000) : -1,
      httpOnly: Boolean(cookie.httpOnly),
      secure: cookie.secure !== false,
      sameSite: normalizeSameSite(cookie.sameSite),
    }))
    .map((cookie) => {
      if (!cookie.sameSite) {
        const { sameSite, ...rest } = cookie
        return rest
      }
      return cookie
    })
  await context.addCookies(browserCookies)
}

async function seedStorage(page, session, origin = config.portalOrigin) {
  await page.addInitScript(
    ({ accessToken, refreshToken, userPhone, expiresAt, origin }) => {
      if (location.origin !== origin || window !== window.top) return
      if (accessToken) localStorage.setItem('access_token', accessToken)
      if (refreshToken) localStorage.setItem('refresh_token', refreshToken)
      if (userPhone) localStorage.setItem('userPhone', userPhone)
      if (expiresAt) localStorage.setItem('access_token_expire', String(expiresAt))
      localStorage.removeItem('version-portal')
    },
    {
      accessToken: session.accessToken || '',
      refreshToken: session.refreshToken || '',
      userPhone: session.userInfo?.mobile || '',
      expiresAt: session.accessTokenExpireAt || '',
      origin,
    },
  )
}

function readTokenFromUrl(url) {
  const match = String(url || '').match(TOKEN_RE)
  try { return match ? decodeURIComponent(match[1]) : '' } catch { return '' }
}

async function existingChromePath() {
  const { access } = await import('node:fs/promises')
  for (const path of CHROME_CANDIDATES) {
    try {
      await access(path)
      return path
    } catch {
      // Try the next locally installed browser.
    }
  }
  return ''
}

async function launchBrowser() {
  const executablePath = await existingChromePath()
  if (executablePath && process.platform === 'darwin') {
    try { return await launchStandardChrome(executablePath) } catch (error) {
      throw Object.assign(new Error(`无法启动独立 Chrome：${error.message}`), { code: 'BROWSER_LAUNCH_FAILED' })
    }
  }
  const attempts = executablePath
    ? [
        { executablePath, headless: true },
        { executablePath, headless: true, args: ['--headless=new'] },
        { executablePath, headless: false },
      ]
    : [{ headless: true }]

  const errors = []
  for (const options of attempts) {
    try {
      return await chromium.launch(options)
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }
  }

  const missingBundled = errors.some((message) => message.includes("Executable doesn't exist"))
  const friendly = new Error(
    missingBundled && !executablePath
      ? '本机未找到可用 Chromium/Chrome。请安装 Google Chrome，或在 backend 目录执行 npm exec playwright install chromium。'
      : `无法启动本机 Chrome：${errors.at(-1) || '未知错误'}`,
  )
  friendly.code = missingBundled && !executablePath ? 'BROWSER_NOT_FOUND' : 'BROWSER_LAUNCH_FAILED'
  friendly.details = errors
  throw friendly
}

export async function closePortalBrowser(sessionId) {
  const runtime = runtimes.get(sessionId)
  if (!runtime) return
  runtimes.delete(sessionId)
  clearTimeout(runtime.timer)
  await runtime.browser.close().catch(() => null)
}

export async function closeAllPortalBrowsers() {
  await Promise.allSettled([...runtimes.keys()].map(closePortalBrowser))
}

function touchRuntime(sessionId, runtime) {
  clearTimeout(runtime.timer)
  runtime.timer = setTimeout(() => { void closePortalBrowser(sessionId) }, BROWSER_IDLE_MS)
  runtime.timer.unref()
}

async function syncCookies(session, context, origin = config.portalOrigin) {
  // cookies(origin + '/') omits SESSION cookies scoped to /nwt.
  const host = new URL(origin).hostname
  const cookies = (await context.cookies()).filter((cookie) => host === cookie.domain.replace(/^\./, '') || host.endsWith(cookie.domain.startsWith('.') ? cookie.domain : `.${cookie.domain}`))
  await setBrowserCookies(session.jar, cookies)
}

export async function ensureWafToken(session, { force = false } = {}) {
  if (starting.has(session.id)) return starting.get(session.id)
  const existing = runtimes.get(session.id)
  if (!force && existing?.browser.isConnected() && !existing.page.isClosed() && existing.accessToken === session.accessToken) {
    touchRuntime(session.id, existing)
    return { ok: true, raw: { reused: true }, data: { reused: true } }
  }
  if (!session.accessToken && !session.artifact) {
    return { ok: false, message: '缺少门户登录凭据，请先登录', errorCode: 'MISSING_ACCESS_TOKEN' }
  }
  const pending = startPortalBrowser(session, force)
  starting.set(session.id, pending)
  try { return await pending } finally { starting.delete(session.id) }
}

async function startPortalBrowser(session, force, { origin = config.portalOrigin, backUrl = config.backUrl, launch = launchBrowser, ssoTimeoutMs = config.portalTouchLoginTimeoutMs } = {}) {
  await closePortalBrowser(session.id)
  session.wafToken = ''
  session.wafHeaderToken = ''
  session.portalKey = ''
  session.dataToken = ''
  let browser
  const captured = []
  let ssoCapture
  let ssoResponse
  let page
  let pair

  try {
    await logEvent('waf:start', { sessionId: session.id, force, hasAccessToken: Boolean(session.accessToken) })
    browser = await launch()
    const context = await browser.newContext({
      extraHTTPHeaders: browserHeaders(),
      userAgent: config.userAgent,
      ignoreHTTPSErrors: true,
      viewport: { width: 390, height: 844 },
    })
    await seedCookies(context, session)
    page = await context.newPage()
    await seedStorage(page, session, origin)

    page.on('request', (request) => {
      const url = request.url()
      if (!url.startsWith(`${origin}/nwt/`)) return
      const query = readTokenFromUrl(url)
      const header = request.headers().xebtxibt || ''
      if (query && header) {
        const path = new URL(url).pathname
        captured.push({ path, method: request.method(), queryLength: query.length, headerLength: header.length })
        // SSO's query/header pair differs from the portal BFF pair.
        if (path === '/nwt/portal-bff/api/keys/v1.0/get') pair = { query, header }
      }
    })

    ssoCapture = await capturePortalSso(context, page, origin)

    const loginUrl = new URL('/nwt/portal/checkLogin', origin)
    loginUrl.searchParams.set('backUrl', backUrl)
    loginUrl.searchParams.set('artifact', session.artifact || '')
    await page.goto(session.accessToken ? backUrl : loginUrl.toString(), { waitUntil: 'domcontentloaded', timeout: 45000 })
    if (!session.accessToken) {
      ssoResponse = await ssoCapture.wait(ssoTimeoutMs)
      const auth = ssoResponse?.response
      if (!ssoResponse || ssoResponse.status < 200 || ssoResponse.status >= 300 || !auth?.access_token) {
        const upstreamMessage = typeof auth === 'object' && (auth?.message || auth?.error_description)
        const diagnostic = ssoResponse?.status
          ? `门户 SSO 返回 HTTP ${ssoResponse.status}${ssoResponse.bodyEmpty ? '，响应正文为空' : ssoResponse.bodyReadError ? '，响应正文读取失败' : '，未返回 access_token'}`
          : ssoResponse?.requestFailed ? `门户 SSO 网络请求失败：${ssoResponse.requestFailed}` : '等待门户 SSO 响应超时'
        throw Object.assign(new Error(upstreamMessage || diagnostic), { code: 'PORTAL_TOKEN_FAILED', messageSource: upstreamMessage ? 'upstream' : 'diagnostic' })
      }
      session.accessToken = auth.access_token
      session.refreshToken = auth.refresh_token || ''
      session.accessTokenExpireAt = auth.expires_in ? Date.now() + Number(auth.expires_in) * 1000 : 0
    }
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => null)
    const storage = await page.evaluate(() => ({ accessToken: localStorage.getItem('access_token'), refreshToken: localStorage.getItem('refresh_token'), expiresAt: localStorage.getItem('access_token_expire') }))
    const auth = ssoResponse?.response
    const accessToken = storage.accessToken || auth?.access_token || session.accessToken
    if (!accessToken) throw Object.assign(new Error(auth?.message || auth?.error_description || '门户 SSO 未返回 access_token'), { code: 'PORTAL_TOKEN_FAILED' })
    session.accessToken = accessToken
    session.refreshToken = storage.refreshToken || auth?.refresh_token || session.refreshToken || ''
    session.accessTokenExpireAt = auth?.expires_in ? Date.now() + Number(auth.expires_in) * 1000 : Number(storage.expiresAt) || session.accessTokenExpireAt || 0

    if (!pair) {
      await page.evaluate(async () => {
        await new Promise((resolve) => {
          const xhr = new XMLHttpRequest()
          xhr.open('POST', '/nwt/portal-bff/api/keys/v1.0/get')
          xhr.timeout = 15000
          xhr.onloadend = resolve
          xhr.send('')
        })
      })
    }
    if (!pair) throw new Error('门户页面未生成 BFF 防护参数')
    await syncCookies(session, context, origin)
    session.wafToken = pair.query
    session.wafHeaderToken = pair.header
    const runtime = { browser, context, page, accessToken: session.accessToken, timer: null }
    runtimes.set(session.id, runtime)
    touchRuntime(session.id, runtime)
    await logEvent('waf:success', { sessionId: session.id, captured, transport: browser.transport || 'browser', queryLength: pair.query.length, headerLength: pair.header.length })
    return { ok: true, data: { reused: false, hasToken: true }, raw: { captured, transport: browser.transport || 'browser', ...(ssoResponse ? { touchLogin: ssoResponse } : {}) } }
  } catch (error) {
    await logEvent('waf:error', {
      sessionId: session.id,
      message: error instanceof Error ? error.message : String(error),
      code: error?.code || '',
      details: error?.details || [],
      captured,
      touchLogin: ssoResponse || ssoCapture?.responses.at(-1),
      requestFailures: ssoCapture?.failures || [],
      finalPage: pagePath(page?.url?.(), origin),
    })
    return {
      ok: false,
      message:
        error?.code === 'BROWSER_NOT_FOUND' || error?.code === 'BROWSER_LAUNCH_FAILED' || error?.code === 'PORTAL_TOKEN_FAILED'
          ? error.message
          : `自动生成 XEbtxIBt 失败：${error instanceof Error ? error.message : '浏览器执行异常'}`,
      errorCode:
        error?.code === 'BROWSER_NOT_FOUND' || error?.code === 'BROWSER_LAUNCH_FAILED' || error?.code === 'PORTAL_TOKEN_FAILED'
          ? error.code
          : 'WAF_BROWSER_FAILED',
      raw: {
        captured,
        details: error?.details || [],
        ...(ssoResponse || ssoCapture?.responses.length ? { touchLogin: ssoResponse || ssoCapture.responses.at(-1) } : {}),
        requestFailures: ssoCapture?.failures || [],
        finalPage: pagePath(page?.url?.(), origin),
        messageSource: error?.messageSource || 'diagnostic',
        ...(ssoCapture?.captureError ? { captureError: ssoCapture.captureError } : {}),
      },
    }
  } finally {
    await ssoCapture?.dispose()
    if (browser && !runtimes.has(session.id)) await browser.close()
  }
}

export const wafInternals = { startPortalBrowser }

// Execute through the page's XMLHttpRequest so the official protection script
// can generate the distinct URL/header values for this exact request.
export async function requestInPage(page, { url, method = 'POST', headers = {}, data }, origin = config.portalOrigin) {
  const target = new URL(url, origin)
  if (target.origin !== origin || !target.pathname.startsWith('/nwt/')) throw new Error('门户请求地址不在允许范围内')
  const traceId = headers.traceId
  const referer = new URL(headers.Referer || page.url(), origin)
  if (referer.origin !== origin) throw new Error('门户来源页不在允许范围内')
  const responses = []
  const onResponse = (response) => {
    const request = response.request()
    const candidate = new URL(request.url())
    if (candidate.origin === target.origin && candidate.pathname === target.pathname && request.method() === method && request.headers().traceid === traceId) responses.push(response)
  }
  page.on('response', onResponse)
  try {
    const result = await page.evaluate(({ path, referer, method, headers, data }) => new Promise((resolve) => {
      history.replaceState(null, '', referer)
      const xhr = new XMLHttpRequest()
      xhr.open(method, path)
      xhr.withCredentials = true
      xhr.timeout = 30000
      for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value)
      xhr.onload = () => resolve({ status: xhr.status, body: xhr.responseText })
      xhr.onerror = () => resolve({ status: 0, error: '门户浏览器网络请求失败' })
      xhr.ontimeout = () => resolve({ status: 0, error: '门户浏览器请求超时' })
      xhr.send(data ?? null)
    }), {
      path: `${target.pathname}${target.search}`,
      referer: `${referer.pathname}${referer.search}`,
      method,
      headers: Object.fromEntries(Object.entries(headers).filter(([name]) => !/^(cookie|origin|referer|user-agent|sec-|xebtxibt)/i.test(name))),
      data,
    })
    const first = responses[0]
    if (first) {
      return { status: first.status(), headers: await first.allHeaders(), data: await first.text().catch(() => '') }
    }
    if (!result.status) throw Object.assign(new Error(result.error || '门户请求未返回响应'), { code: 'PORTAL_BROWSER_NETWORK_ERROR' })
    return { status: result.status, headers: {}, data: result.body }
  } finally {
    page.off('response', onResponse)
  }
}

export async function requestInPortalBrowser(session, args) {
  const ready = await ensureWafToken(session)
  if (!ready.ok) throw Object.assign(new Error(ready.message), { code: ready.errorCode, raw: ready.raw })
  const runtime = runtimes.get(session.id)
  clearTimeout(runtime.timer)
  try {
    return await requestInPage(runtime.page, args)
  } finally {
    await syncCookies(session, runtime.context).catch((error) => logEvent('portal:cookie-sync:error', { sessionId: session.id, message: error.message }))
    touchRuntime(session.id, runtime)
  }
}
