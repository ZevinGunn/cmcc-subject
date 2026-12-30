import { chromium } from 'playwright'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { StarbucksError } from './starbucksError.js'

const configuration = {"organization": "BbYdjRZ8pcNU9gt6YcBV", "appId": "default", "publicKey": "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCSI8/YFlLqQAaVwwqACyCYy93DVM3/9q0urfDQ8XM9A0pZiQt1NOVM2XbEoZalISdDXHw6PjmHWLzMzZXALWIIERmCp+MXUkvU+iCzWBqiYG40phAO3iBAWc/huNYCmoBUXnGWDja5r6aG1XuLgg5OebZNSzmqcc+H6vOC2doc+QIDAQAB", "apiHost": "bff.starbucks.com.cn", "staticHost": "https://bff.starbucks.com.cn", "protocol": "https", "apiPath": "/deviceprofile/v4", "useShortBox": true}
const sdkHash = '2ce242e8ef85e98812b54bcf40298eecbdaa10990d636e22c75daa39e9cecaae'
let sdkDownload: Promise<string> | undefined
async function officialSdk() {
  sdkDownload ||= (async () => {
    const response = await fetch('https://bff.starbucks.com.cn/fp.min.js', { signal: AbortSignal.timeout(15000), redirect: 'error' })
    if (!response.ok) throw new Error('SDK_DOWNLOAD_FAILED')
    const script = await response.text()
    if (createHash('sha256').update(script).digest('hex') !== sdkHash) throw new Error('SDK_BASELINE_CHANGED')
    return script
  })().catch(error => { sdkDownload = undefined; throw error })
  return sdkDownload
}

export async function starbucksDeviceToken(): Promise<string> {
  let profile: string | undefined
  let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined
  let server: ReturnType<typeof createServer> | undefined
  try {
    const script = await officialSdk()
    server = createServer((req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      if (req.url === '/fp/sdk.js') { res.setHeader('Content-Type', 'application/javascript'); res.end(script); return }
      if (req.url !== '/fp') { res.writeHead(404); res.end(); return }
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end('<!doctype html><title>设备验证</title><script>window._smReadyFuncs=[];window._smConf='
        + JSON.stringify(configuration) + ';window._smConf.onError=function(c){window.__sdkError=c}</script><script src="/fp/sdk.js"></script>')
    })
    await new Promise<void>((resolve, reject) => { server!.once('error', reject); server!.listen(0, '127.0.0.1', resolve) })
    const port = (server.address() as import('node:net').AddressInfo).port
    profile = await fs.mkdtemp(path.join(os.tmpdir(), 'starbucks-sdk-'))
    context = await chromium.launchPersistentContext(profile, {
      channel: 'chrome', headless: true,
      // This temporary profile is used only for the document's localhost SDK page.
      args: ['--disable-gpu', '--disable-web-security', '--disable-blink-features=AutomationControlled'],
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
    })
    const page = await context.newPage()
    const registration = page.waitForResponse(response => {
      const url = new URL(response.url())
      return url.hostname === 'bff.starbucks.com.cn' && url.pathname === '/deviceprofile/v4' && response.request().method() !== 'OPTIONS'
    }, { timeout: 15000 })
    // Attach the rejection handler before navigation so a navigation failure cannot leave an unhandled promise.
    const registered = registration.then(async response => {
      const body = await response.json()
      if (response.status() !== 200 || Number(body.code) !== 1100) throw new Error('SDK_REGISTRATION_REJECTED')
    })
    void registered.catch(() => {})
    await page.goto(`http://127.0.0.1:${port}/fp`, { waitUntil: 'domcontentloaded', timeout: 15000 })
    await page.waitForFunction(() => {
      const w = window as any
      return w.__sdkError !== undefined || /^B.{88}$/.test(String(w.SMSdk?.getDeviceId?.() || ''))
    }, undefined, { timeout: 15000 })
    await registered
    const token = await page.evaluate(() => {
      const w = window as any
      return w.__sdkError !== undefined ? '' : String(w.SMSdk?.getDeviceId?.() || '')
    })
    if (!/^B[^\r\n]{88}$/.test(token)) throw new Error('SDK_REJECTED')
    return token
  } catch {
    throw new StarbucksError('设备验证未完成，请稍后重试', 503, 'DEVICE_VERIFICATION_UNAVAILABLE')
  } finally {
    if (context) await context.close()
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()))
    if (profile) await fs.rm(profile, { recursive: true, force: true })
  }
}
