import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { createServer } from '../../frontend/node_modules/vite/dist/node/index.js'

const phone = '13800138000'
const oldSession = { sessionId: 'existing-login', phone: '13900139000', userInfo: { mobile: '13900139000' }, activeAccountId: '13900139000' }
const image = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="28"><text y="20">30-10=?</text></svg>').toString('base64')
let server
let browser
let origin

test.before(async () => {
  server = await createServer({
    root: fileURLToPath(new URL('../../frontend', import.meta.url)),
    server: { host: '127.0.0.1', port: 0 },
    logLevel: 'error',
  })
  await server.listen()
  origin = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROME_PATH || (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined),
    headless: true,
  })
})

test.after(async () => {
  await browser?.close()
  await server?.close()
})

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

async function openLogin(t, overrides = {}, viewport = { width: 390, height: 844 }) {
  const context = await browser.newContext({ viewport })
  t.after(() => context.close())
  const page = await context.newPage()
  const calls = []
  const unexpected = []
  await page.addInitScript((saved) => {
    localStorage.setItem('bmcc-business-session', JSON.stringify(saved))
  }, oldSession)
  await page.route(`${origin}/api/**`, async (route) => {
    const path = new URL(route.request().url()).pathname
    calls.push(path)
    const reply = (body, status = 200) => route.fulfill({ status, json: body })
    if (overrides[path]) return overrides[path]({ route, reply, calls })
    if (path === '/api/logs/frontend') return reply({ ok: true })
    if (path === '/api/auth/session') {
      return reply({ ok: true, data: { session: { id: route.request().method() === 'GET' ? oldSession.sessionId : 'draft-login', hasPortalToken: true } } })
    }
    if (path.startsWith('/api/auth/session/')) return reply({ ok: true })
    if (path === '/api/auth/prepare') return reply({ ok: true, data: { prepared: true } })
    if (path === '/api/auth/captcha') return reply({ ok: true, data: { image } })
    if (path === '/api/auth/send-sms') return reply({ ok: true, data: { session: { id: 'draft-login' }, cooldownSeconds: 60 } })
    if (path === '/api/business/query') return reply({ ok: true, data: {} })
    unexpected.push(path)
    return route.abort()
  })
  await page.goto(`${origin}/home#/login?from=business`)
  const phoneInput = page.getByPlaceholder('请输入手机号')
  await phoneInput.fill(phone)
  t.after(() => assert.deepEqual(unexpected, [], 'UI verification must not call unmocked business endpoints'))
  return { page, calls, phoneInput }
}

async function readyToLogin(page) {
  await page.locator('.captcha-img img').waitFor()
  await page.getByPlaceholder('输入图形验证码').fill('20')
  await page.getByRole('button', { name: '发送验证码', exact: true }).click()
  await page.getByRole('button', { name: '60s', exact: true }).waitFor()
  await page.getByPlaceholder('输入短信验证码').fill('123456')
}

test('login draft waits for initialization and preserves the existing authenticated account', async (t) => {
  const prepareStarted = deferred()
  const releasePrepare = deferred()
  const { page, calls, phoneInput } = await openLogin(t, {
    '/api/auth/prepare': async ({ reply }) => {
      prepareStarted.resolve()
      await releasePrepare.promise
      return reply({ ok: true, data: { prepared: true } })
    },
  })
  await prepareStarted.promise
  try {
    assert.equal(await phoneInput.isDisabled(), true)
    assert.equal(await page.locator('.captcha-img').isDisabled(), true)
    assert.equal(calls.filter((path) => path === '/api/auth/captcha').length, 0)
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('bmcc-business-session'))), oldSession)
  } finally {
    releasePrepare.resolve()
  }
  await page.locator('.captcha-img img').waitFor()
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('bmcc-business-session'))), oldSession)
  assert.equal(calls.filter((path) => path === '/api/auth/session').length, 2) // Existing-account check + one draft.
})

test('initialization failure is visible and restart creates a fresh draft without sending SMS', async (t) => {
  let prepares = 0
  const { page, calls } = await openLogin(t, {
    '/api/auth/prepare': ({ reply }) => reply(++prepares === 1
      ? { ok: false, message: '登录页初始化失败', errorCode: 'PREPARE_FAILED', raw: { status: 503 } }
      : { ok: true, data: { prepared: true } }),
  })
  const failure = page.getByRole('alert')
  await failure.waitFor()
  assert.match(await failure.innerText(), /登录页初始化失败/)
  await failure.getByText('查看接口响应', { exact: true }).click()
  assert.match(await failure.locator('pre').innerText(), /PREPARE_FAILED/)
  assert.equal(calls.includes('/api/auth/captcha'), false)
  await failure.getByRole('button', { name: '重新开始登录' }).click()
  await page.locator('.captcha-img img').waitFor()
  assert.equal(prepares, 2)
  assert.equal(calls.includes('/api/auth/send-sms'), false)
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('bmcc-business-session'))), oldSession)
})

test('SSO failure retains the exact callback and allows a deliberate fresh login on mobile and desktop', async (t) => {
  const callback = { ok: false, message: '门户 SSO HTTP 400', errorCode: 'PORTAL_TOKEN_FAILED', raw: { httpStatus: 400, contentType: 'text/html', body: '      ', bodyLength: 6, bodyEmpty: true } }
  const { page, calls } = await openLogin(t, {
    '/api/auth/login': ({ reply }) => reply(callback),
  })
  await readyToLogin(page)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const failure = page.getByRole('alert')
  await failure.waitFor()
  await failure.getByText('查看接口响应', { exact: true }).click()
  assert.equal(await page.locator('.message-toast').count(), 0, 'A previous SMS success toast must not cover the login failure')
  assert.deepEqual(JSON.parse(await failure.locator('pre').innerText()), callback)
  for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 900 }]) {
    await page.setViewportSize(viewport)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await failure.getByRole('button', { name: '重新开始登录' }).scrollIntoViewIfNeeded()
    if (process.env.BMCC_UI_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.BMCC_UI_SCREENSHOT_DIR}/login-error-${viewport.width}.png`, fullPage: true })
  }
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('bmcc-business-session'))), oldSession)
  await failure.getByRole('button', { name: '重新开始登录' }).click()
  await page.locator('.captcha-img img').waitFor()
  assert.equal(await page.getByPlaceholder('输入短信验证码').inputValue(), '')
  assert.equal(calls.filter((path) => path === '/api/auth/send-sms').length, 1)
})

test('only a completed portal login replaces the active account', async (t) => {
  const loginStarted = deferred()
  const releaseLogin = deferred()
  const { page } = await openLogin(t, {
    '/api/auth/login': async ({ reply }) => {
      loginStarted.resolve()
      await releaseLogin.promise
      return reply({ ok: true, data: { session: { id: 'verified-login', hasPortalToken: true }, userInfo: { mobile: phone } } })
    },
  })
  await readyToLogin(page)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await loginStarted.promise
  try {
    assert.equal(await page.getByRole('button', { name: '登录中', exact: true }).isDisabled(), true)
    assert.equal(await page.locator('.captcha-img').isDisabled(), true)
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('bmcc-business-session'))), oldSession)
  } finally {
    releaseLogin.resolve()
  }
  await page.waitForURL(/#\/business$/)
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('bmcc-business-session')))
  assert.equal(saved.sessionId, 'verified-login')
  assert.equal(saved.phone, phone)
})

test('a non-JSON gateway failure retains its HTTP status and response body', async (t) => {
  const body = '<html>upstream unavailable</html>'
  const { page } = await openLogin(t, {
    '/api/auth/login': ({ route }) => route.fulfill({ status: 502, contentType: 'text/html', body }),
  })
  await readyToLogin(page)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const failure = page.getByRole('alert')
  await failure.waitFor()
  await failure.getByText('查看接口响应', { exact: true }).click()
  const payload = JSON.parse(await failure.locator('pre').innerText())
  assert.equal(payload.httpStatus, 502)
  assert.equal(payload.raw, body)
})
