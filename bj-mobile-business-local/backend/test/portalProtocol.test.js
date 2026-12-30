import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import { once } from 'node:events'
import { chromium } from 'playwright'
import { CookieJar } from 'tough-cookie'
import { createPortalKeyMaterial, decryptPortalBody, encryptPortalBody } from '../src/services/cryptoService.js'
import { initPortalKey, normalizePortalResponse } from '../src/services/portalClient.js'
import { closePortalBrowser, ensureWafToken, requestInPage, wafInternals } from '../src/services/wafClient.js'
import { setBrowserCookies } from '../src/utils/cookieJar.js'
import { sanitize } from '../src/utils/logger.js'
import { sanitizeExternalUrl } from '../src/utils/http.js'
import { launchStandardChrome } from '../src/services/standardChrome.js'

test('uses the server-issued AES key and wraps it with the separately decoded RSA public key', () => {
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 512 })
  const aesKey = 'testServerKey123'
  const material = createPortalKeyMaterial({ publicKey: 'signed-public', keyCipher: 'signed-cipher' }, {
    decode: (value) => value === 'signed-public' ? pair.publicKey.export({ type: 'spki', format: 'pem' }) : aesKey,
  })
  assert.equal(material.portalKey, aesKey)
  assert.equal(material.dataToken.length, 88)
  const padded = crypto.privateDecrypt({ key: pair.privateKey, padding: crypto.constants.RSA_NO_PADDING }, Buffer.from(material.dataToken, 'base64'))
  assert.equal(padded.subarray(padded.indexOf(0, 2) + 1).toString(), aesKey)
  assert.deepEqual(decryptPortalBody(encryptPortalBody({ code: 'need_sms_check', message: '需要短信确认' }, material.portalKey), aesKey), { code: 'need_sms_check', message: '需要短信确认' })
})

test('rejects an incomplete HTTP 200 key response instead of announcing login readiness', async () => {
  const session = { id: 'invalid-key-test', accessToken: 'test', portalKey: 'old', dataToken: 'old' }
  const raw = { publicKey: 'invalid', keyCipher: 'invalid' }
  let attempts = 0
  const result = await initPortalKey(session, {
    prepare: async () => ({ ok: true }),
    request: async () => { attempts += 1; return { status: 200, data: raw } },
  })
  assert.equal(result.ok, false)
  assert.equal(result.errorCode, 'PORTAL_KEY_INVALID')
  assert.deepEqual(result.raw, raw)
  assert.equal(session.portalKey, '')
  assert.equal(session.dataToken, '')
  assert.equal(attempts, 1)
})

test('retains business rejection and SMS callback envelopes separately from HTTP success', () => {
  for (const raw of [
    { success: false, code: 'need_sms_check', message: '需要短信确认', data: { smsType: 'test' } },
    { success: false, code: 'portalGlobalErr', message: '会话过期', data: null },
  ]) {
    const result = normalizePortalResponse({ status: 200 }, raw)
    assert.equal(result.ok, true)
    assert.equal(result.raw, raw)
    assert.equal(result.message, raw.message)
  }
})

test('keeps /nwt cookies and host-only boundaries when synchronizing the browser', async () => {
  const jar = new CookieJar()
  await setBrowserCookies(jar, [
    { name: 'SESSION', value: 'test', domain: 'service.bj.10086.cn', path: '/nwt', secure: true },
    { name: 'shared', value: 'test', domain: '.10086.cn', path: '/', secure: true },
  ])
  assert.match(await jar.getCookieString('https://service.bj.10086.cn/nwt/portal'), /SESSION=test/)
  assert.doesNotMatch(await jar.getCookieString('https://service.bj.10086.cn/'), /SESSION/)
  assert.doesNotMatch(await jar.getCookieString('https://sub.service.bj.10086.cn/nwt/portal'), /SESSION/)
  assert.match(await jar.getCookieString('https://login.10086.cn/'), /shared=test/)
})

test('redacts WAF parameters from request/redirect diagnostics', () => {
  const url = 'https://service.bj.10086.cn/?XEbtxIBt=secret-value'
  assert.doesNotMatch(sanitizeExternalUrl(url), /secret-value/)
  assert.doesNotMatch(JSON.stringify(sanitize({ location: url, XEbtxIBt: 'secret-value' })), /secret-value/)
})

test('official checkLogin page performs SSO before establishing the reusable BFF browser session', async (t) => {
  let exchanges = 0
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    if (path === '/nwt/portal/checkLogin') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(`<script>
        const open = XMLHttpRequest.prototype.open;
        XMLHttpRequest.prototype.open = function(method, path) {
          open.call(this, method, path + '?XEbtxIBt=query-for-' + path);
          this.setRequestHeader('XEbtxIBt', 'header-for-' + path);
        };
        const login = new XMLHttpRequest();
        login.open('POST', '/nwt/sso/touchLogin');
        login.onload = () => {
          const auth = JSON.parse(login.responseText);
          localStorage.setItem('access_token', auth.access_token);
          localStorage.setItem('refresh_token', auth.refresh_token);
          const keys = new XMLHttpRequest();
          keys.open('POST', '/nwt/portal-bff/api/keys/v1.0/get');
          keys.send('');
        };
        login.send('');
      </script>`)
    } else if (path === '/nwt/sso/touchLogin') {
      exchanges += 1
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ access_token: 'test-access', refresh_token: 'test-refresh', expires_in: 3600 }))
    } else res.end('{}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const origin = `http://127.0.0.1:${server.address().port}`
  const session = { id: 'sso-bootstrap-test', artifact: 'test-artifact', jar: new CookieJar(), portalKey: 'old-key' }
  t.after(() => closePortalBrowser(session.id))
  const result = await wafInternals.startPortalBrowser(session, false, {
    origin,
    backUrl: `${origin}/nwt/portal/packageQuery`,
    launch: () => process.platform === 'darwin'
      ? launchStandardChrome(process.env.PLAYWRIGHT_CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
      : chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROME_PATH, headless: true }),
  })
  assert.equal(result.ok, true)
  assert.equal(exchanges, 1)
  assert.equal(session.accessToken, 'test-access')
  assert.equal(session.refreshToken, 'test-refresh')
  assert.ok(session.accessTokenExpireAt > Date.now())
  assert.equal(session.portalKey, '')
  assert.match(session.wafToken, /portal-bff/)
  assert.notEqual(session.wafToken, session.wafHeaderToken)
  assert.equal(result.raw.touchLogin.status, 200)
  const reused = await ensureWafToken(session)
  assert.equal(reused.data.reused, true)
  assert.equal(exchanges, 1)
})

test('retains an official SSO refusal and closes the failed browser without trying parameter variants', async () => {
  const raw = { code: 'SSO_ARTIFACT_EXPIRED', message: '登录凭据已过期' }
  const origin = 'https://service.bj.10086.cn'
  const listeners = new Map()
  let closed = 0
  let visits = 0
  const page = {
    addInitScript: async () => {},
    on: (name, callback) => listeners.set(name, callback),
    goto: async () => {
      visits += 1
      listeners.get('response')({ url: () => `${origin}/nwt/sso/touchLogin`, status: () => 200, text: async () => JSON.stringify(raw) })
    },
    waitForLoadState: async () => {},
    evaluate: async () => ({ accessToken: null, refreshToken: null, expiresAt: null }),
  }
  const session = { id: 'sso-refusal-test', artifact: 'test-artifact', jar: new CookieJar() }
  const result = await wafInternals.startPortalBrowser(session, false, {
    launch: async () => ({
      newContext: async () => ({ newPage: async () => page }),
      close: async () => { closed += 1 },
    }),
  })
  assert.equal(result.ok, false)
  assert.equal(result.errorCode, 'PORTAL_TOKEN_FAILED')
  assert.equal(result.message, raw.message)
  assert.equal(result.raw.messageSource, 'upstream')
  assert.deepEqual(result.raw.touchLogin.response, raw)
  assert.equal(visits, 1)
  assert.equal(closed, 1)
})

test('browser transport uses fresh distinct URL/header values and exposes the original 302 without replay', async (t) => {
  const seen = []
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/nwt/portal')) {
      res.setHeader('Content-Type', 'text/html')
      res.end(`<script>
        const open = XMLHttpRequest.prototype.open;
        let sequence = 0;
        XMLHttpRequest.prototype.open = function(method, path) {
          open.call(this, method, path + '?XEbtxIBt=url-' + (++sequence));
          this.setRequestHeader('XEbtxIBt', 'header-' + sequence);
        };
      </script>`)
      return
    }
    if (req.url.startsWith('/nwt/')) {
      seen.push({ url: req.url, header: req.headers.xebtxibt, referer: req.headers.referer })
      if (req.url.startsWith('/nwt/commit')) {
        res.writeHead(302, { Location: '/' })
        res.end('portal redirect')
      } else {
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.setHeader('Set-Cookie', 'SESSION=browser-only; Path=/nwt')
        res.end(JSON.stringify({ code: 'need_sms_check', message: '需要短信确认' }))
      }
      return
    }
    res.end('landing page')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const origin = `http://127.0.0.1:${server.address().port}`
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.goto(`${origin}/nwt/portal`)
  const headers = { traceId: 'test-trace', XEbtxIBt: 'stale-token', Referer: `${origin}/nwt/portal/qqtzxBroadbandOrder` }
  const response = await requestInPage(page, { url: `${origin}/nwt/query`, method: 'POST', headers, data: '' }, origin)
  assert.equal(response.status, 200)
  assert.equal(JSON.parse(response.data).message, '需要短信确认')
  assert.deepEqual(seen[0], { url: '/nwt/query?XEbtxIBt=url-1', header: 'header-1', referer: `${origin}/nwt/portal/qqtzxBroadbandOrder` })
  const redirect = await requestInPage(page, { url: `${origin}/nwt/commit`, method: 'POST', headers, data: 'test' }, origin)
  assert.equal(redirect.status, 302)
  assert.equal(redirect.headers.location, '/')
  assert.equal(seen.filter((item) => item.url.startsWith('/nwt/commit')).length, 1)
  await assert.rejects(() => requestInPage(page, { url: 'https://example.com/nwt/query', headers }, origin), /允许范围/)
})

test('captures an empty HTTP 400 before the official page redirects', async (t) => {
  let exchanges = 0
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/nwt/portal/checkLogin')) {
      res.setHeader('Content-Type', 'text/html')
      res.end(`<script>
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/nwt/sso/touchLogin');
        xhr.onloadend = () => { location.href = '/login?artifact=private'; };
        xhr.send('');
      </script>`)
    } else if (req.url === '/nwt/sso/touchLogin') {
      exchanges += 1
      res.writeHead(400, { 'Content-Type': 'text/html' })
      res.end(' \r\n   ')
    } else res.end('login')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const origin = `http://127.0.0.1:${server.address().port}`
  const result = await wafInternals.startPortalBrowser({ id: 'sso-blank-test', artifact: 'test-artifact', jar: new CookieJar() }, false, {
    origin,
    backUrl: `${origin}/nwt/portal/packageQuery`,
    launch: () => chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true }),
  })
  assert.equal(result.ok, false)
  assert.equal(result.errorCode, 'PORTAL_TOKEN_FAILED')
  assert.equal(result.raw.touchLogin.status, 400)
  assert.equal(result.raw.touchLogin.response, ' \r\n   ')
  assert.equal(result.raw.touchLogin.bodyLength, 6)
  assert.equal(result.raw.messageSource, 'diagnostic')
  assert.match(result.message, /HTTP 400.*正文为空/)
  assert.equal(exchanges, 1)
  assert.ok(!result.raw.finalPage.includes('private'))
})
