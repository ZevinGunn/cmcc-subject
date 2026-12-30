import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import express from 'express'
import { StarbucksClient, StarbucksError, LEGACY_VERSION, LEGACY_CHANNEL, normalizeStarbucksCoupons, type StarbucksProtocolConfig } from '../services/starbucksProtocol.js'
import { StarbucksStore } from '../services/starbucksStore.js'
import { StarbucksService } from '../services/starbucks.js'
import { createStarbucksRouter } from '../routes/starbucks.js'
import { collectStarbucksCoupons, isStarbucksSmsCode, effectiveCouponStatus, formatStarbucksCodes, matchesStarbucksExpiry } from '../../shared/starbucks.js'

function protocol() {
  const jwk = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' })
  const hex = (key: string) => Buffer.from(String(jwk[key]), 'base64url').toString('hex')
  return { APP_VERSION: '10.32.0', CHANNEL: '02103200', APPID: 'test-app', UA: 'test', AES_KEY_STR: '0123456789abcdef0123456789abcdef', AES_IV_STR: '0123456789abcdef',
    RSA: Object.fromEntries(['n', 'd', 'p', 'q', 'dp', 'dq', 'qinv'].map(k => [k, hex(k === 'qinv' ? 'qi' : k)])), SIGNATURE_VERSION: 1, LOGIN_AES_KEY: '0123456789abcdef0123456789abcdef', LOGIN_AES_IV: '0123456789abcdef', DEVICE: { os_name: 'Android', language: 'zh', timezone: 'Asia/Shanghai', id: '0123456789abcdef0123456789abcdef', app_version: '10.32.0' } } as StarbucksProtocolConfig
}
const rawCoupon = (code = 'fixture-coupon-code', status = 'AVAILABLE', expiry = 2000000000) => ({
  couponEntity: { title: '测试好礼券', status, expiredTimeStamp: expiry, memberBenefitId: code, shortCouponNo: `short-${code}` },
  couponStyle: { couponExpiryTimeStr: '测试有效期', couponDiscountDesc: '测试说明' },
})
function fixture() {
  process.env.CMCC_DB_ENCRYPTION_KEY ||= crypto.randomBytes(32).toString('base64')
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'starbucks-test-'))
  const store = new StarbucksStore(directory)
  let mode = '', calls = 0
  const client = {
    sms: async () => {
      calls++
      if (mode === 'network') throw new StarbucksError('模拟网络失败', 502)
      if (mode === 'security') throw new StarbucksError('星巴克安全校验未通过', 403, 'UPSTREAM_SECURITY_CHECK_REQUIRED')
    },
    login: async () => ({ access_token: 'fixture-only-access-token', customer_id: 'MEM_TEST_ACCOUNT' }),
    coupons: async () => {
      if (mode === 'expired') throw new StarbucksError('模拟登录过期', 401, 'SESSION_EXPIRED')
      if (mode === 'network') throw new StarbucksError('模拟网络失败', 502)
      return normalizeStarbucksCoupons([rawCoupon(), { ...rawCoupon('main'), couponSetList: [rawCoupon('child-1'), rawCoupon('child-2')] }])
    },
  }
  const service = new StarbucksService(store, () => client)
  return { directory, store, service, setMode: (value: string) => { mode = value }, smsCalls: () => calls, close: () => fs.rmSync(directory, { recursive: true, force: true }) }
}

test('coupon trees retain parent and children, deduplicate by actual code, and use seconds or milliseconds correctly', () => {
  const main = { ...rawCoupon('main'), couponSetList: [rawCoupon('child-1'), rawCoupon('child-2'), rawCoupon('child-1')] }
  const coupons = normalizeStarbucksCoupons([main], 1900000000000)
  assert.equal(coupons.length, 3)
  assert.deepEqual(coupons.map(c => c.code), ['main', 'child-1', 'child-2'])
  assert.equal(coupons[0].expiresAt, 2000000000000)
  assert.equal(coupons[0].status, 'active')
  assert.equal(normalizeStarbucksCoupons([rawCoupon('milliseconds', 'AVAILABLE', 2000000000000)], 1900000000000)[0].status, 'active')
  assert.equal(normalizeStarbucksCoupons([rawCoupon('expired', 'AVAILABLE', 1)])[0].status, 'expired')
  assert.equal(normalizeStarbucksCoupons([rawCoupon('used', 'USED')])[0].status, 'used')
  assert.equal(normalizeStarbucksCoupons([rawCoupon('unknown', 'NEW_STATE')])[0].status, 'unknown')
  assert.equal(effectiveCouponStatus({ ...coupons[0], expiresAt: 1 }), 'expired')
  assert.equal(new Set(coupons.map(c => c.id)).size, 3)
  assert.ok(!coupons.some(c => c.numberMasked.includes('short-main')))
})

test('document SMS, form login, token exchange, optional profile and complete coupon pagination', async () => {
  const config = protocol(), requests: any[] = []
  let client: StarbucksClient
  let deviceCalls = 0
  client = new StarbucksClient(config, async (url, init) => {
    const endpoint = new URL(String(url)).pathname
    const headers = init!.headers as Record<string, string>
    let plain: string
    if (endpoint.endsWith('/login')) {
      const mime = new URLSearchParams(String(init!.body)).get('body')!
      const decipher = crypto.createDecipheriv('aes-256-cbc', Buffer.from(config.LOGIN_AES_KEY!), Buffer.from(config.LOGIN_AES_IV!))
      plain = Buffer.concat([decipher.update(Buffer.from(mime, 'base64')), decipher.final()]).toString()
      assert.ok(mime.endsWith('\n'))
      assert.equal(headers.loginType, 'PIN_CODE')
    } else plain = client.decrypt(JSON.parse(String(init!.body)).encrypted)
    const body = JSON.parse(plain)
    requests.push({ endpoint, headers, body })
    const legacy = /\/sms\/send$|\/login$|\/access_token$/.test(endpoint)
    assert.ok(headers['x-signature'].startsWith('version=1,channel=' + (legacy ? LEGACY_CHANNEL : config.CHANNEL) + ','))
    assert.equal(headers['x-device-id'], config.DEVICE.id)
    assert.equal(headers['Sm-Token'], legacy ? undefined : 'fixture-sdk-token')
    assert.equal(headers['x-app-version'], legacy ? LEGACY_VERSION : config.APP_VERSION)
    let result: any = { code: 200 }
    if (endpoint.endsWith('/sms/send')) assert.deepEqual(body, { device: { ...config.DEVICE, app_version: LEGACY_VERSION }, phoneNumber: '13800000000', template: 'create-cn', token: '' })
    else if (endpoint.endsWith('/login')) {
      assert.deepEqual(body, { cellPhone: '13800000000', pin: '000000', device: { ...config.DEVICE, app_version: LEGACY_VERSION } })
      result.data = { source: 'login_pin', token: 'fixture-auth' }
    } else if (endpoint.endsWith('/access_token')) {
      assert.deepEqual(body, { code: 'fixture-auth', grant_type: 'authorization_code' })
      assert.equal(headers['x-msr-version'], '2')
      result.data = { access_token: 'fixture-access' }
    } else if (endpoint.endsWith('/detail')) {
      assert.deepEqual(body, { adCode: '' })
      assert.equal(headers.Accept, 'application/vnd.api+json')
      result = { code: '', data: { customerId: 'MEM_TEST' } }
    } else if (endpoint.endsWith('/coupon/list')) {
      assert.equal(new URL(String(url)).search, '')
      assert.equal(body.base.memberLevel, '')
      result = { couponNum: 2, hasNext: false, couponList: [rawCoupon(body.params.pageNum === 1 ? 'first' : 'second')] }
    }
    return new Response(client.encrypt(JSON.stringify(result)), { status: endpoint.endsWith('/access_token') ? 201 : 200 })
  }, async () => { deviceCalls++; return 'fixture-sdk-token' })
  await client.sms('13800000000')
  const session = await client.login('13800000000', '000000')
  assert.equal(session.customer_id, 'MEM_TEST')
  assert.equal(session.device?.id, config.DEVICE.id)
  assert.equal((await client.coupons(session)).length, 2)
  assert.equal(requests.filter(r => r.endpoint.endsWith('/coupon/list')).length, 2)
  assert.equal(deviceCalls, 1)
})

test('HTML errors are not reflected, 403 does not imply expired login, 401 does', async () => {
  const config = protocol()
  for (const status of [403, 502, 401]) {
    const client = new StarbucksClient(config, async () => new Response('<html>private upstream token</html>', { status }), async () => 'fixture-sdk-token')
    await assert.rejects(client.request('/test', {}), (error: any) => {
      assert.equal(error.message.includes('<html>'), false)
      assert.equal(error.message.includes('private upstream token'), false)
      assert.equal(error.code === 'SESSION_EXPIRED', status === 401)
      return true
    })
  }
})

test('HTTP or business 469 is a security rejection, never SMS success or session expiry', async () => {
  const config = protocol()
  for (const format of ['json', 'encrypted', 'html', 'business']) {
    let client: StarbucksClient
    client = new StarbucksClient(config, async () => {
      const body = JSON.stringify({ code: 469, message: 'private upstream details' })
      return new Response(format === 'encrypted' ? client.encrypt(body) : format === 'html' ? '<html>private upstream details</html>' : body,
        { status: format === 'business' || format === 'encrypted' ? 200 : 469 })
    }, async () => 'fixture-sdk-token')
    await assert.rejects(client.sms('13800000000'), (error: any) => {
      assert.equal(error.status, 403)
      assert.equal(error.code, 'UPSTREAM_SECURITY_CHECK_REQUIRED')
      assert.match(error.message, /官方 App/)
      assert.ok(!error.message.includes('private upstream details'))
      return true
    })
  }
})

test('optional member lookup failures retain an exchanged session, but confirmed expiry does not', async () => {
  for (const status of [502, 401]) {
    const client = new StarbucksClient(protocol(), async url => {
      const endpoint = new URL(String(url)).pathname
      if (endpoint.endsWith('/login')) return Response.json({ code: 200, data: { token: 'fixture-login-token' } })
      if (endpoint.endsWith('/access_token')) return Response.json({ access_token: 'fixture-access-token' }, { status: 201 })
      return new Response('upstream failure', { status })
    }, async () => 'fixture-sdk-token')
    if (status === 401) await assert.rejects(client.login('13800000000', '0000'), (e: any) => e.code === 'SESSION_EXPIRED')
    else assert.equal((await client.login('13800000000', '0000')).access_token, 'fixture-access-token')
  }
})

test('corrupt encrypted account data cannot be silently overwritten by a new login', async () => {
  const f = fixture()
  try {
    await f.service.sms('alice', '13800000000')
    await f.service.login('alice', '13800000000', '0000')
    const file = path.join(f.directory, fs.readdirSync(f.directory)[0])
    fs.writeFileSync(file, 'fixture-corrupt-content')
    await f.service.sms('alice', '13800000001')
    await assert.rejects(f.service.login('alice', '13800000001', '0000'))
    assert.equal(fs.readFileSync(file, 'utf8'), 'fixture-corrupt-content')
  } finally { f.close() }
})

test('account storage encrypts tokens/codes, isolates users, preserves login on list failure and invalidates only on confirmed expiry', async t => {
  const start = Date.now()
  t.mock.method(Date, 'now', () => start)
  const f = fixture()
  try {
    await f.service.sms('alice', '13800000000')
    f.setMode('network')
    const result = await f.service.login('alice', '13800000000', '0000')
    assert.ok(result.warning)
    const id = result.accountId
    assert.equal(f.store.read('alice').length, 1)
    assert.deepEqual(f.service.state('bob').accounts, [])
    await assert.rejects(f.service.refresh('bob', id), /不属于当前用户/)
    f.setMode('')
    await f.service.refresh('alice', id)
    const view = f.service.state('alice').accounts[0]
    assert.equal(view.coupons.length, 4)
    const exported = await f.service.codes('alice', id, view.coupons.map(c => c.id), true)
    assert.equal(exported.codes.length, 4)
    assert.equal(new Set(exported.codes.map(c => c.code)).size, 4)
    assert.ok(!JSON.stringify(view).includes('fixture-only-access-token'))
    assert.ok(!JSON.stringify(view).includes('fixture-coupon-code'))
    assert.ok(!JSON.stringify(view).includes('13800000000'))
    const file = path.join(f.directory, fs.readdirSync(f.directory)[0]), content = fs.readFileSync(file, 'utf8')
    assert.ok(!content.includes('fixture-only-access-token') && !content.includes('fixture-coupon-code'))
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.equal(new StarbucksStore(f.directory).read('alice')[0].id, id)
    f.setMode('network')
    await assert.rejects(f.service.refresh('alice', id))
    assert.equal(f.service.state('alice').accounts[0].coupons.length, 4)
    assert.equal(f.service.state('alice').accounts[0].invalidAt, undefined)
    f.setMode('expired')
    await assert.rejects(f.service.refresh('alice', id))
    assert.ok(f.service.state('alice').accounts[0].invalidAt)
    await assert.rejects(f.service.codes('alice', id, [view.coupons[0].id], true))
    f.setMode('')
    t.mock.method(Date, 'now', () => start + 61000)
    await f.service.sms('alice', '13800000000')
    await f.service.login('alice', '13800000000', '0000')
    assert.equal(f.service.state('alice').accounts.length, 1)
    assert.equal(f.service.state('alice').accounts[0].id, id)
    await f.service.remove('alice', id)
    assert.deepEqual(f.service.state('alice').accounts, [])
  } finally { f.close() }
})

test('SMS rate reservation prevents simultaneous duplicates including after a timeout', async () => {
  const f = fixture()
  try {
    f.setMode('network')
    await assert.rejects(f.service.sms('alice', '13800000000'))
    await assert.rejects(f.service.login('alice', '13800000000', '0000'), { code: 'SMS_REQUIRED' })
    await assert.rejects(f.service.sms('bob', '13800000000'), (e: any) => e.status === 429)
    assert.equal(f.smsCalls(), 1)
  } finally { f.close() }
})

test('API enforces authentication, same-origin custom header, ownership and input validation', async () => {
  const f = fixture(), app = express()
  app.use(express.json())
  app.use('/api/starbucks', createStarbucksRouter(f.service, async req => {
    const name = req.header('x-test-user')
    if (!name) throw new StarbucksError('需要站点登录', 401, 'SITE_LOGIN_REQUIRED')
    return { key: name, name }
  }))
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  const port = (server.address() as { port: number }).port
  const call = (endpoint: string, method = 'GET', body?: object, user = 'alice', extra: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}/api/starbucks${endpoint}`, {
    method, headers: { 'x-starbucks-client': '1', 'x-test-user': user, 'Content-Type': 'application/json', ...extra }, ...(body ? { body: JSON.stringify(body) } : {}),
  })
  try {
    assert.equal((await call('/state', 'GET', undefined, '')).status, 401)
    assert.equal((await call('/state', 'GET', undefined, 'alice', { 'x-starbucks-client': '' })).status, 403)
    assert.equal((await call('/state', 'GET', undefined, 'alice', { Origin: 'https://evil.example' })).status, 403)
    assert.equal((await call('/auth/sms', 'POST', { phone: '13800000000' })).status, 404)
    assert.equal((await call('/auth/login', 'POST', { phone: '13800000000', pin: '000000' })).status, 404)
    assert.equal((await call('/send', 'POST', { phone: 'bad' })).status, 400)
    assert.equal((await call('/login', 'POST', { phone: '13800000000', code: '000000' })).status, 409)
    const sent = await call('/send', 'POST', { phone: '13800000000' })
    assert.equal(sent.status, 200)
    assert.equal(sent.headers.get('cache-control'), 'no-store')
    assert.equal(f.smsCalls(), 1)
    assert.equal((await call('/login', 'POST', { phone: '13800000000', code: '000000' }, 'bob')).status, 409)
    for (const code of ['000', '123456789', '12ab', '', null]) {
      assert.equal((await call('/login', 'POST', { phone: '13800000000', code })).status, 400)
    }
    const loggedIn = await call('/login', 'POST', { phone: '13800000000', code: '0000' })
    assert.equal(loggedIn.status, 200)
    const login = await loggedIn.json()
    const id = login.data.accountId
    assert.equal((await call(`/accounts/${id}/refresh`, 'POST', {}, 'bob')).status, 404)
    assert.equal((await call(`/accounts/${id}/codes`, 'POST', { ids: ['bad'] })).status, 400)
    const ids = login.data.accounts[0].coupons.map((c: any) => c.id)
    assert.equal((await call(`/accounts/${id}/codes`, 'POST', { ids })).status, 200)
    assert.equal((await call(`/accounts/${id}/remove`, 'DELETE', undefined, 'bob')).status, 404)
    assert.equal((await call(`/accounts/${id}/remove`, 'DELETE')).status, 200)
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); f.close() }
})

test('自定义复制字段的全部组合保留跨账号分类，纯券码不混入号码或有效期', () => {
  const codes = [
    { id: 'a', title: '15 元券', phoneMasked: '138****0001', code: 'CODE-A', shortCode: '', expiryText: '期限甲' },
    { id: 'b', title: '5 元券', phoneMasked: '139****0002', code: 'CODE-B', shortCode: '', expiryText: '期限乙' },
    { id: 'c', title: '5 元券', phoneMasked: '137****0003', code: 'CODE-C', shortCode: '', expiryText: '期限丙' },
  ]
  assert.equal(formatStarbucksCodes(codes), '5 元券 × 2\n139****0002｜CODE-B｜期限乙\n137****0003｜CODE-C｜期限丙\n\n15 元券 × 1\n138****0001｜CODE-A｜期限甲')
  for (let combination = 0; combination < 8; combination++) {
    const fields = { phone: Boolean(combination & 1), code: Boolean(combination & 2), expiry: Boolean(combination & 4) }
    const text = formatStarbucksCodes(codes, fields)
    if (!combination) { assert.equal(text, ''); continue }
    assert.ok(text.startsWith('5 元券 × 2\n'))
    assert.equal(text.split('5 元券 × 2').length, 2)
    assert.equal(text.split('15 元券 × 1').length, 2)
    for (const coupon of codes) {
      assert.equal(text.includes(coupon.phoneMasked), fields.phone)
      assert.equal(text.includes(coupon.code), fields.code)
      assert.equal(text.includes(coupon.expiryText), fields.expiry)
    }
    assert.equal(text.includes('｜'), [fields.phone, fields.code, fields.expiry].filter(Boolean).length > 1)
  }
  assert.equal(formatStarbucksCodes(codes, { phone: false, code: true, expiry: false }), '5 元券 × 2\nCODE-B\nCODE-C\n\n15 元券 × 1\nCODE-A')
  assert.equal(formatStarbucksCodes([], { phone: true, code: true, expiry: true }), '')
  assert.match(formatStarbucksCodes([{ ...codes[0], expiryText: '' }], { phone: false, code: false, expiry: true }), /有效期未知$/)
})

test('cross-account aggregation retains equal coupon ids and expiry filters include the selected Shanghai end day', () => {
  const now = Date.parse('2026-10-17T12:00:00+08:00')
  const coupon = normalizeStarbucksCoupons([rawCoupon('same-code')], now)[0]
  const account = { id: 'one', phoneMasked: '138****0001', customerMasked: '', updatedAt: '', coupons: [coupon] }
  const all = collectStarbucksCoupons([account, { ...account, id: 'two', phoneMasked: '138****0002', invalidAt: 'expired' }], 'all', now)
  assert.equal(all.length, 2)
  assert.notEqual(all[0].key, all[1].key)
  assert.equal(all[1].invalidAt, 'expired')
  assert.equal(collectStarbucksCoupons([account], 'missing', now).length, 0)
  const expiring = { ...coupon, expiresAt: Date.parse('2026-10-19T23:59:59.999+08:00') }
  assert.equal(matchesStarbucksExpiry(expiring, '7', '', '', now), true)
  assert.equal(matchesStarbucksExpiry(expiring, 'all', '2026-10-19', '2026-10-19', now), true)
  assert.equal(matchesStarbucksExpiry({ ...expiring, expiresAt: expiring.expiresAt + 1 }, 'all', '', '2026-10-19', now), false)
  assert.equal(matchesStarbucksExpiry({ ...coupon, expiresAt: null }, 'unknown', '', '', now), true)
  assert.equal(matchesStarbucksExpiry({ ...coupon, expiresAt: null }, 'all', '2026-10-19', '', now), false)
  assert.equal(matchesStarbucksExpiry({ ...coupon, expiresAt: now - 1 }, 'expired', '', '', now), true)
  assert.equal(matchesStarbucksExpiry({ ...coupon, expiresAt: now - 1 }, '7', '', '', now), false)
})

test('短信发码记录按站点用户和号码隔离，过期或成功后不可复用', async t => {
  const f = fixture()
  t.after(f.close)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const phone = '13800000000'
  const login = (owner = 'alice', number = phone) => f.service.login(owner, number, '0000')
  await assert.rejects(login(), { code: 'SMS_REQUIRED' })
  await f.service.sms('alice', phone)
  await assert.rejects(login('bob'), { code: 'SMS_REQUIRED' })
  await assert.rejects(login('alice', '13800000001'), { code: 'SMS_REQUIRED' })
  now += 300000
  await assert.rejects(login(), { code: 'SMS_REQUIRED' })
  await f.service.sms('alice', phone)
  const [first, second] = await Promise.allSettled([login(), login()])
  assert.equal(first.status, 'fulfilled')
  assert.ok(second.status === 'rejected' && second.reason.code === 'SMS_REQUIRED')
})

test('短信请求识别 HTTP 和业务限流，验证码错误不泄漏响应内容', async () => {
  const config = protocol()
  for (const status of [200, 429]) {
    const client = new StarbucksClient(config, async () => new Response(status === 429 ? '<html>private</html>' : '{"code":429}', { status }), async () => 'fixture-sdk-token')
    await assert.rejects(client.sms('13800000000'), { status: 429, code: 'UPSTREAM_RATE_LIMITED' })
  }
  const client = new StarbucksClient(config, async () => new Response('{"message":"Wrong captcha.","code":400}'), async () => 'fixture-sdk-token')
  await assert.rejects(client.login('13800000000', '0000'), { code: 'INVALID_PIN', status: 400 })
})

test('v1 login uses MIME base64 form encoding and signs the exact form text', async () => {
  const config = { ...protocol(), APP_VERSION: '10.32.0', CHANNEL: '02103200', SIGNATURE_VERSION: 1 as const, LOGIN_AES_KEY: '0123456789abcdef0123456789abcdef', LOGIN_AES_IV: '0123456789abcdef' }
  let captured = false
  const client = new StarbucksClient(config, async (address, options) => {
    if (String(address).endsWith('/app-bff-api/login')) {
      captured = true
      const headers = options!.headers as Record<string, string>, form = String(options!.body)
      assert.equal(headers['Content-Type'], 'application/x-www-form-urlencoded')
      assert.equal(headers.loginType, 'PIN_CODE')
      assert.equal(headers['Sm-Token'], undefined)
      const mime = new URLSearchParams(form).get('body')!
      assert.ok(mime.endsWith('\n'))
      assert.ok(mime.trimEnd().split('\n').every(l => l.length <= 76))
      const decipher = crypto.createDecipheriv('aes-256-cbc', Buffer.from(config.LOGIN_AES_KEY), Buffer.from(config.LOGIN_AES_IV))
      const decoded = JSON.parse(Buffer.concat([decipher.update(Buffer.from(mime, 'base64')), decipher.final()]).toString())
      assert.equal(decoded.cellPhone, '13800000000')
      assert.equal(decoded.pin, '000000')
      const nonce = headers['x-signature'].match(/nonce=([^,]+)/)![1]
      assert.match(nonce, /^[0-9A-VXYZabcdefghijklmnopqrstuvwxyz._~-]{32}$/)
      assert.ok(headers['x-signature'].endsWith(client.sign(nonce, '/app-bff-api/login', '', form, LEGACY_CHANNEL)))
      return new Response('{"code":200,"data":{"token":"fixture-auth-code"}}')
    }
    if (String(address).includes('access_token')) return new Response('{"code":200,"data":{"access_token":"fixture-session"}}')
    return new Response('{}')
  }, async () => 'test-device-token')
  await client.login('13800000000', '000000')
  assert.equal(captured, true)
})

test('document device identity survives restart and stays isolated by owner and phone', () => {
  const f = fixture()
  try {
    const first = f.store.device('alice', '13800000000')
    assert.match(first.id, /^[a-f0-9]{32}$/)
    assert.deepEqual(new StarbucksStore(f.directory).device('alice', '13800000000'), first)
    assert.notEqual(f.store.device('bob', '13800000000').id, first.id)
    assert.notEqual(f.store.device('alice', '13800000001').id, first.id)
    const encrypted = fs.readFileSync(path.join(f.directory, 'devices.local'), 'utf8')
    assert.ok(!encrypted.includes(first.id) && !encrypted.includes('13800000000'))
  } finally { f.close() }
})

test('security rejection refreshes SDK once, reuses the device, and never retries a timeout', async () => {
  let tokens = 0, sends = 0
  const config = protocol()
  const headers: Record<string, string>[] = []
  const client = new StarbucksClient(config, async (_url, init) => {
    sends++; headers.push(init!.headers as Record<string, string>)
    return sends === 1 ? new Response('{}', { status: 469 }) : Response.json({ code: 200, couponNum: 0, couponList: [] })
  }, async () => 'fixture-sdk-' + ++tokens)
  await client.coupons({ access_token: 'fixture-session' })
  assert.equal(tokens, 2)
  assert.equal(sends, 2)
  assert.equal(headers[0]['x-device-id'], headers[1]['x-device-id'])
  assert.notEqual(headers[0]['Sm-Token'], headers[1]['Sm-Token'])
  let failures = 0
  const timeout = new StarbucksClient(protocol(), async () => { failures++; throw new Error('timeout') }, async () => 'fixture-sdk')
  await assert.rejects(timeout.sms('13800000000'), { code: 'UPSTREAM_NETWORK' })
  assert.equal(failures, 1)
})

test('coupon count takes precedence over hasNext and incomplete repeated pages fail', async () => {
  const client = new StarbucksClient(protocol(), async () => Response.json({ couponNum: 2, hasNext: false, couponList: [rawCoupon('only')] }), async () => 'fixture-sdk')
  await assert.rejects(client.coupons({ access_token: 'fixture-access' }), { code: 'COUPONS_INCOMPLETE' })
})

test('mismatched current version is rejected before network or device profiling', () => {
  assert.throws(() => new StarbucksClient({ ...protocol(), APP_VERSION: '10.33.3', CHANNEL: '02103200' }), /配置/)
})

test('legacy SMS and login work without SDK and keep matching version, channel, and device identity', async () => {
  const config = protocol()
  const seen: any[] = []
  let client: StarbucksClient
  client = new StarbucksClient(config, async (url, init) => {
    const endpoint = new URL(String(url)).pathname, headers = init!.headers as Record<string, string>
    seen.push({ endpoint, headers })
    if (endpoint.endsWith('/sms/send')) {
      const body = JSON.parse(client.decrypt(JSON.parse(String(init!.body)).encrypted))
      assert.equal(body.device.app_version, LEGACY_VERSION)
      return Response.json({ code: 200 })
    }
    if (endpoint.endsWith('/login')) return Response.json({ code: 200, data: { token: 'fixture-auth' } })
    if (endpoint.endsWith('/access_token')) return Response.json({ access_token: 'fixture-access' })
    return Response.json({})
  }, async () => { throw new Error('SDK unavailable for current version') })
  await client.sms('13800000000')
  const session = await client.login('13800000000', '000000')
  assert.equal(session.access_token, 'fixture-access')
  for (const { headers } of seen.slice(0, 3)) {
    assert.equal(headers['User-Agent'], 'com.starbucks.cn/10.26.0')
    assert.equal(headers['x-app-version'], LEGACY_VERSION)
    assert.ok(headers['x-signature'].startsWith('version=1,channel=02102600,'))
    assert.equal(headers['Sm-Token'], undefined)
  }
  assert.equal(new Set(seen.slice(0, 3).map(r => r.headers['x-device-id'])).size, 1)
})

test('token exchange follows the four ordered candidates with consistent body and header versions', async () => {
  const calls: any[] = []
  let client: StarbucksClient
  client = new StarbucksClient(protocol(), async (url, init) => {
    const endpoint = new URL(String(url)).pathname
    if (endpoint.endsWith('/login')) return Response.json({ code: 200, data: { token: 'fixture-auth' } })
    if (endpoint.endsWith('/access_token')) {
      const headers = init!.headers as Record<string, string>
      const body = JSON.parse(client.decrypt(JSON.parse(String(init!.body)).encrypted))
      calls.push({ endpoint, version: headers['x-app-version'], signature: headers['x-signature'], body })
      if (calls.length < 4) return Response.json({ code: 400 })
      return Response.json({ data: { access_token: 'fixture-final' } })
    }
    return Response.json({})
  }, async () => 'fixture-sdk')
  assert.equal((await client.login('13800000000', '000000')).access_token, 'fixture-final')
  assert.deepEqual(calls.map(c => [c.endpoint, c.version, !!c.body.device]), [
    ['/app-bff-lgc/default/login/access_token', '10.26.0', false],
    ['/app-bff-lgc/default/login/access_token', '10.26.0', true],
    ['/app-bff-lgc/default/login/access_token', '10.32.0', false],
    ['/app-bff-api/default/login/access_token', '10.26.0', false],
  ])
  assert.equal(calls[1].body.device.app_version, '10.26.0')
  assert.ok(calls.every(c => c.body.code === 'fixture-auth'))
  assert.ok(calls.every(c => c.signature.includes('channel=' + (c.version === '10.26.0' ? '02102600' : '02103200'))))
})

test('token exchange stops on uncertain network results and retains security rejection over business errors', async () => {
  for (const mode of ['network', 'security']) {
    let calls = 0
    const client = new StarbucksClient(protocol(), async url => {
      if (String(url).endsWith('/login')) return Response.json({ code: 200, data: { token: 'fixture-auth' } })
      calls++
      if (mode === 'network') throw new Error('timeout')
      if (calls === 1) return Response.json({ code: 469, message: 'Wrong captcha.' })
      return Response.json({ code: 10005, message: 'Wrong captcha.' })
    }, async () => 'fixture-sdk')
    await assert.rejects(client.login('13800000000', '000000'), { code: mode === 'network' ? 'UPSTREAM_NETWORK' : 'UPSTREAM_SECURITY_CHECK_REQUIRED' })
    assert.equal(calls, mode === 'network' ? 1 : 4)
  }
})

test('短信验证码前后端统一接受4至8位数字，拒绝其他格式', () => {
  for (const code of ['0000', '12345', '000000', '1234567', '00000000']) assert.equal(isStarbucksSmsCode(code), true, code)
  for (const code of ['', '123', '123456789', '12ab', '1234 ', '１２３４', undefined, null, 1234]) assert.equal(isStarbucksSmsCode(code), false)
})

test('旧协议入口与服务端共享同一个错误类型及默认属性', async () => {
  const { StarbucksError: ServiceError } = await import('../services/starbucksError.js')
  assert.equal(ServiceError, StarbucksError)
  const error = new ServiceError('fixture')
  assert.ok(error instanceof StarbucksError)
  assert.equal(error.status, 400)
  assert.equal(error.code, 'STARBUCKS_ERROR')
})
