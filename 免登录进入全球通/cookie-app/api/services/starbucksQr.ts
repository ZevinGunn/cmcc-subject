import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import net from 'node:net'
import { chromium, type BrowserContext } from 'playwright'
import QRCode from 'qrcode'
import { StarbucksError } from './starbucksError.js'
import type { StarbucksSession } from './starbucksProtocol.js'
import { findStarbucksPhone } from './starbucksWeb.js'
import type { StarbucksQrView } from '../../shared/starbucks.js'

type Authorization = { phone: string; session: StarbucksSession }
type QrReply = { status: 'waiting' | 'scanned' | 'verifying' | 'expired'; authorization?: Authorization }
export type StarbucksQrBrowser = { image: string; poll: () => Promise<QrReply>; close: () => Promise<void> }
type QrSession = { owner: string; expires: number; view: StarbucksQrView; browser?: StarbucksQrBrowser; authorization?: Authorization; polling?: Promise<void>; completion?: Promise<unknown>; expiry: NodeJS.Timeout }

// Observe only the official page's own responses. OAuth codes and sid never reach the site browser.
export class StarbucksQrCapture {
  private status: QrReply['status'] = 'waiting'
  private token = ''
  private phone = ''
  private failure?: StarbucksError
  observe(address: string, status: number, body: any, sid = '') {
    const url = new URL(address)
    const ping = url.origin === 'https://profile.starbucks.com.cn' && url.pathname === '/api/qrcode/ping'
    const oauth = url.origin === 'https://auth.starbucks.com.cn' && url.pathname === '/web/login/oauth/access_token'
    const profile = url.origin === 'https://profile.starbucks.com.cn' && ['/api/account/detail', '/api/v2/customers/detail'].includes(url.pathname)
    if (!ping && !oauth && !profile) return
    if (profile && !this.token) return
    const code = String(body?.error?.code ?? body?.code ?? '')
    if (status === 469 || code === '469') {
      this.failure = new StarbucksError('官网安全校验未通过，请先在星巴克 App 中完成验证，再重新扫码', 403, 'UPSTREAM_SECURITY_CHECK_REQUIRED')
      return
    }
    if (ping) {
      if (body?.token && status === 200) this.status = 'verifying'
      else if (code === '80035') this.status = 'expired'
      else if (code === '80033') this.status = 'scanned'
      else if (status !== 200 && code !== '80032') this.failure = new StarbucksError('官网扫码状态查询失败，请重新获取二维码', 502, 'QR_UPSTREAM_REJECTED')
      return
    }
    if (status < 200 || status >= 300 || (code && !['0', '200'].includes(code))) {
      this.failure = new StarbucksError(oauth ? '官网未能完成登录，请重新扫码' : '官网账号验证未完成，请重新扫码', 502, 'QR_UPSTREAM_REJECTED')
      return
    }
    if (oauth) {
      const token = sid || body?.access_token || body?.token
      if (typeof token !== 'string' || !token || /[\x00-\x20;\x7f]/.test(token)) {
        this.failure = new StarbucksError('官网未返回有效登录凭证，请重新扫码', 502, 'UPSTREAM_FORMAT')
        return
      }
      this.token = token
      this.status = 'verifying'
    } else if (this.token) {
      this.phone = findStarbucksPhone(body)
      if (!this.phone) this.failure = new StarbucksError('官网未返回完整账号手机号，请重新扫码；未保存不明身份的账号', 502, 'PROFILE_UNAVAILABLE')
    }
  }
  poll(): QrReply {
    if (this.token && this.phone) return { status: 'verifying', authorization: { phone: this.phone, session: { access_token: this.token, source: 'web' } } }
    if (this.failure) throw this.failure
    return { status: this.status }
  }
}

async function openQrBrowser(): Promise<StarbucksQrBrowser> {
  const listener = net.createServer()
  await new Promise<void>((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve) })
  const port = (listener.address() as net.AddressInfo).port
  await new Promise<void>(resolve => listener.close(() => resolve()))
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'starbucks-qr-'))
  const executable = process.env.STARBUCKS_CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  // The reference tool connects to a regular Chrome process through CDP.
  // Use a dedicated temporary profile; never clear or reuse the user's browser.
  const chrome = spawn(executable, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' })
  let failed = false
  chrome.on('error', () => { failed = true })
  const closeChrome = async () => {
    if (chrome.exitCode === null) {
      const stopped = new Promise<void>(resolve => chrome.once('exit', () => resolve()))
      chrome.kill('SIGTERM')
      await Promise.race([stopped, new Promise(resolve => setTimeout(resolve, 3000))])
      if (chrome.exitCode === null) chrome.kill('SIGKILL')
    }
    await fs.rm(profile, { recursive: true, force: true }).catch(() => {})
  }
  let browser: Awaited<ReturnType<typeof chromium.connectOverCDP>>
  try {
    let endpoint = ''
    for (let attempt = 0; attempt < 40; attempt++) {
      if (failed || chrome.exitCode !== null) break
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(500) })
        const target = new URL((await response.json()).webSocketDebuggerUrl)
        if (target.protocol === 'ws:' && target.hostname === '127.0.0.1' && Number(target.port) === port) { endpoint = target.href; break }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    if (!endpoint) throw new Error('Chrome unavailable')
    browser = await chromium.connectOverCDP(endpoint, { timeout: 10000 })
  } catch {
    await closeChrome()
    throw new StarbucksError('官网登录二维码加载失败，请确认本机 Chrome 可用后重试', 502, 'QR_BROWSER_UNAVAILABLE')
  }
  const close = async () => { await browser.close().catch(() => {}); await closeChrome() }
  let context: BrowserContext | undefined
  try {
    context = browser.contexts()[0]
    const page = await context.newPage()
    const capture = new StarbucksQrCapture()
    let responses = Promise.resolve()
    page.on('response', response => {
      const url = new URL(response.url())
      const oauth = url.origin === 'https://auth.starbucks.com.cn' && url.pathname === '/web/login/oauth/access_token'
      const profile = url.origin === 'https://profile.starbucks.com.cn' && ['/api/qrcode/ping', '/api/account/detail', '/api/v2/customers/detail'].includes(url.pathname)
      if (!oauth && !profile) return
      responses = responses.then(async () => {
        const body = await response.json().catch(() => null)
        const cookie = oauth ? (await context!.cookies('https://profile.starbucks.com.cn')).find(cookie => cookie.name === 'sid')?.value : ''
        let sid = ''
        try { sid = cookie ? decodeURIComponent(cookie) : '' } catch { /* Invalid cookies are rejected by the capture. */ }
        capture.observe(response.url(), response.status(), body, sid)
      }).catch(() => { capture.observe(response.url(), 502, null) })
    })
    await page.goto('https://www.starbucks.com.cn/account/', { waitUntil: 'domcontentloaded', timeout: 45000 })
    const tab = page.getByText('扫码登录', { exact: true }).first()
    await tab.waitFor({ state: 'visible', timeout: 10000 })
    await page.waitForTimeout(1200)
    // Let the official page initialize its device SDK before requesting a seed.
    await page.waitForFunction(() => Boolean((window as any).SMSdk?.getDeviceId?.()), { timeout: 10000 })
    const seedResponse = page.waitForResponse(response => {
      const url = new URL(response.url())
      return url.origin === 'https://profile.starbucks.com.cn' && url.pathname === '/api/qrcode/seed'
    }, { timeout: 20000 })
    // Handle the waiter even when the click itself fails.
    void seedResponse.catch(() => {})
    await tab.click()
    const response = await seedResponse
    if (!response.ok()) throw new StarbucksError(`官网二维码暂不可用（HTTP ${response.status()}），请稍后重新获取`, 502, 'QR_UPSTREAM_REJECTED')
    const seed = (await response.json()).seed
    if (typeof seed !== 'string' || !seed || seed.length > 4096) throw new StarbucksError('官网未返回有效登录二维码', 502, 'UPSTREAM_FORMAT')
    const image = await QRCode.toDataURL(seed, { width: 320, margin: 2 })
    return {
      image,
      close,
      poll: async () => {
        if (page.isClosed() || !browser.isConnected()) throw new StarbucksError('官网登录窗口已关闭，请重新获取二维码', 502, 'QR_BROWSER_UNAVAILABLE')
        await responses
        return capture.poll()
      },
    }
  } catch (error) {
    await close()
    if (error instanceof StarbucksError) throw error
    throw new StarbucksError('官网登录二维码加载失败，请确认本机 Chrome 可用后重试', 502, 'QR_BROWSER_UNAVAILABLE')
  }
}

export class StarbucksQrLogins {
  private sessions = new Map<string, QrSession>()
  constructor(readonly open = openQrBrowser, readonly now = Date.now) {}
  start(owner: string) {
    for (const [id, session] of this.sessions) if (session.owner === owner || session.expires <= this.now()) this.dispose(id)
    if (this.sessions.size >= 8) throw new StarbucksError('当前扫码人数较多，请稍后重试', 429)
    const id = crypto.randomUUID()
    const expiry = setTimeout(() => this.dispose(id), 180000)
    expiry.unref()
    const expires = this.now() + 180000
    const session: QrSession = { owner, expires, view: { id, status: 'starting', expiresAt: expires }, expiry }
    this.sessions.set(id, session)
    void this.open().then(browser => {
      if (this.sessions.get(id) !== session) { void browser.close().catch(() => {}); return }
      session.browser = browser
      session.view = { id, status: 'waiting', expiresAt: expires, image: browser.image }
    }).catch(error => {
      if (this.sessions.get(id) !== session) return
      session.view = { id, status: 'error', expiresAt: expires, message: error instanceof StarbucksError ? error.message : '二维码加载失败，请重新获取' }
    })
    return { ...session.view }
  }
  private get(owner: string, id: string) {
    const session = this.sessions.get(id)
    if (!session || session.owner !== owner) throw new StarbucksError('扫码会话不存在或已过期，请重新获取', 404, 'QR_NOT_FOUND')
    if (session.expires <= this.now()) { this.dispose(id); throw new StarbucksError('二维码已过期，请重新获取', 410, 'QR_EXPIRED') }
    return session
  }
  async poll(owner: string, id: string) {
    const session = this.get(owner, id)
    if (session.browser && !session.authorization && ['waiting', 'scanned', 'verifying'].includes(session.view.status)) {
      if (!session.polling) session.polling = session.browser.poll().then(reply => {
        // A cancelled or replaced session must never complete a later login.
        if (this.sessions.get(id) !== session) return
        session.view.status = reply.status
        if (reply.authorization) { session.authorization = reply.authorization; session.view.status = 'authorized' }
        if (reply.authorization || reply.status === 'expired') {
          void session.browser?.close().catch(() => {})
          session.browser = undefined
        }
      }).finally(() => { session.polling = undefined })
      try { await session.polling } catch (error) {
        if (this.sessions.get(id) !== session) return this.get(owner, id).view
        session.view.status = 'error'
        session.view.message = error instanceof StarbucksError ? error.message : '扫码状态查询失败，请重新获取二维码'
        void session.browser?.close().catch(() => {})
        session.browser = undefined
      }
    }
    this.get(owner, id)
    return { ...session.view }
  }
  finish<T>(owner: string, id: string, save: (authorization: Authorization) => Promise<T>): Promise<T> {
    const session = this.get(owner, id)
    if (session.completion) return session.completion as Promise<T>
    if (!session.authorization) throw new StarbucksError('请先使用星巴克 App 扫码并确认登录', 409, 'QR_NOT_READY')
    // Keep an acknowledgement for retries when the connection drops after saving.
    clearTimeout(session.expiry)
    session.expires = this.now() + 180000
    session.expiry = setTimeout(() => this.dispose(id), 180000)
    session.expiry.unref()
    session.completion = Promise.resolve().then(() => save(session.authorization!)).then(reply => {
      session.authorization = undefined
      return reply
    }).catch(error => { session.completion = undefined; throw error })
    return session.completion as Promise<T>
  }
  cancel(owner: string, id: string) {
    const session = this.sessions.get(id)
    if (session && session.owner !== owner) throw new StarbucksError('扫码会话不存在', 404, 'QR_NOT_FOUND')
    this.dispose(id)
  }
  private dispose(id: string) {
    const session = this.sessions.get(id)
    this.sessions.delete(id)
    if (session) clearTimeout(session.expiry)
    void session?.browser?.close().catch(() => {})
  }
}
