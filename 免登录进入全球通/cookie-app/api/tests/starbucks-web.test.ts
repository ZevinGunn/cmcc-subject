import assert from 'node:assert/strict'
import { test } from 'node:test'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import { StarbucksWebClient } from '../services/starbucksWeb.js'
import { StarbucksQrCapture, StarbucksQrLogins, type StarbucksQrBrowser } from '../services/starbucksQr.js'
import { StarbucksService } from '../services/starbucks.js'
import { StarbucksStore } from '../services/starbucksStore.js'
import { StarbucksError } from '../services/starbucksProtocol.js'
import { createStarbucksRouter } from '../routes/starbucks.js'

test('扫码 OAuth 使用官网 code 和 sid，手机号必须来自官方资料接口', async () => {
  const requests: string[] = []
  const client = new StarbucksWebClient(async (url, init) => {
    const target = new URL(String(url)), headers = init!.headers as Record<string, string>
    requests.push(target.pathname)
    assert.equal(init!.redirect, 'error')
    if (target.hostname === 'auth.starbucks.com.cn') {
      assert.deepEqual(JSON.parse(String(init!.body)), { remember_me: false, code: 'fixture-oauth-code', grant_type: 'authorization_code' })
      assert.equal(headers.Origin, 'https://www.starbucks.com.cn')
      return new Response(JSON.stringify({ access_token: 'body-token' }), { status: 201, headers: { 'Set-Cookie': 'sid=fixture%2Bsid; Secure; HttpOnly' } })
    }
    assert.equal(headers.Cookie, 'sid=fixture+sid')
    if (init!.method === 'GET') return new Response('{}', { status: 404 })
    assert.equal(init!.body, '{}')
    return Response.json({ data: { customer: { cellPhone: '13800000000' } } })
  })
  assert.deepEqual(await client.exchangeCode('fixture-oauth-code'), { session: { access_token: 'fixture+sid', source: 'web' }, phone: '13800000000' })
  assert.deepEqual(requests, ['/web/login/oauth/access_token', '/api/account/detail', '/api/v2/customers/detail'])
  const unidentified = new StarbucksWebClient(async url => Response.json(String(url).includes('access_token') ? { access_token: 'test-sid' } : { phone: '138****0000' }))
  await assert.rejects(unidentified.exchangeCode('code'), (error: StarbucksError) => error.code === 'PROFILE_UNAVAILABLE')
})

test('明文查券保持参考工具签名原文与封装，并使用已有本地 RSA 密钥', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sbux-protocol-'))
  const previous = process.env.STARBUCKS_PROTOCOL_FILE
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = pair.privateKey.export({ format: 'jwk' })
  const RSA = Object.fromEntries(['n', 'd', 'p', 'q', 'dp', 'dq', 'qinv'].map(name => [name, Buffer.from(String(jwk[name === 'qinv' ? 'qi' : name]), 'base64url').toString('hex')]))
  process.env.STARBUCKS_PROTOCOL_FILE = path.join(folder, 'protocol.local')
  fs.writeFileSync(process.env.STARBUCKS_PROTOCOL_FILE, JSON.stringify({ APP_VERSION: '10.28.5', CHANNEL: 'old', APPID: 'old', UA: 'old', AES_KEY_STR: '0'.repeat(32), AES_IV_STR: '0'.repeat(16), RSA, DEVICE: { id: 'fixture' } }))
  try {
    let count = 0
    const client = new StarbucksWebClient(async (url, init) => {
      count++
      const target = new URL(String(url)), headers = init!.headers as Record<string, string>, body = String(init!.body)
      assert.equal(target.hostname, 'bff.starbucks.com.cn')
      assert.equal(target.searchParams.get('appid'), '859977c6f22b4f9ce98d4b02d031b4a8')
      assert.equal(body, '{"base":{"adCode":"","birthday":"","memberLevel":"WELCOME"},"params":{"scene":"ME","channel":"ALL"}}')
      const signature = headers['x-signature'].match(/^version=2,channel=02103300,nonce=(\d+),sign=(.+)$/)!
      assert.equal(signature[1], target.searchParams.get('timestamp'))
      const seed = `2#02103300#${signature[1]}#${target.pathname}#${target.searchParams.toString()}#${body}`
      assert.equal(crypto.verify('sha256', Buffer.from(seed), pair.publicKey, Buffer.from(signature[2], 'base64')), true)
      assert.equal(headers.Authorization, 'Bearer fixture-sid')
      assert.equal(headers['x-app-version'], '10.33.0')
      return Response.json({ code: 200, data: { couponList: [{ couponEntity: { memberBenefitId: 'fixture-code', title: '饮品券', status: 'AVAILABLE', expiredTimeStamp: 2000000000 } }] } })
    })
    const coupons = await client.coupons({ access_token: 'fixture-sid', source: 'web' })
    assert.equal(coupons[0].code, 'fixture-code')
    assert.equal(coupons[0].expiresAt, 2000000000000)
    assert.equal(count, 1, '参考工具返回完整列表，不添加旧版分页参数')
  } finally {
    if (previous === undefined) delete process.env.STARBUCKS_PROTOCOL_FILE; else process.env.STARBUCKS_PROTOCOL_FILE = previous
    fs.rmSync(folder, { recursive: true, force: true })
  }
})

test('扫码登录拒绝非标准响应、风控、过期登录，不回显上游秘密', async () => {
  for (const status of [401, 469, 502]) {
    const client = new StarbucksWebClient(async () => new Response('<html>fixture-private-token</html>', { status }))
    await assert.rejects(client.exchangeCode('code'), (error: StarbucksError) => {
      assert.ok(!error.message.includes('fixture-private-token'))
      assert.equal(error.code, status === 401 ? 'SESSION_EXPIRED' : status === 469 ? 'UPSTREAM_SECURITY_CHECK_REQUIRED' : 'UPSTREAM_FORMAT')
      return true
    })
  }
})

const ready = () => new Promise(resolve => setImmediate(resolve))
test('官网扫码等待 OAuth 与资料校验，不接受未登录、外域或不完整身份', () => {
  const capture = new StarbucksQrCapture()
  const profile = 'https://profile.starbucks.com.cn/api/v2/customers/detail'
  const oauth = 'https://auth.starbucks.com.cn/web/login/oauth/access_token'
  const ping = 'https://profile.starbucks.com.cn/api/qrcode/ping?seed=fixture'
  capture.observe(profile, 401, {})
  capture.observe('https://evil.example/api/v2/customers/detail', 200, { cellPhone: '13900000000' }, 'attacker-sid')
  assert.deepEqual(capture.poll(), { status: 'waiting' })
  capture.observe(ping, 400, { error: { code: 80033 } })
  assert.equal(capture.poll().status, 'scanned')
  capture.observe(ping, 200, { token: 'fixture-oauth-code' })
  assert.deepEqual(capture.poll(), { status: 'verifying' })
  capture.observe(oauth, 201, {}, 'fixture-sid')
  assert.deepEqual(capture.poll(), { status: 'verifying' })
  capture.observe(profile, 200, { data: { cellPhone: '13800000000' } })
  assert.deepEqual(capture.poll().authorization, { phone: '13800000000', session: { access_token: 'fixture-sid', source: 'web' } })
  const unidentified = new StarbucksQrCapture()
  unidentified.observe(oauth, 201, { access_token: 'fixture-token' })
  unidentified.observe(profile, 200, { cellPhone: '138****0000' })
  assert.throws(() => unidentified.poll(), (error: StarbucksError) => error.code === 'PROFILE_UNAVAILABLE')
  const blocked = new StarbucksQrCapture()
  blocked.observe(oauth, 469, { token: 'must-not-be-saved' })
  assert.throws(() => blocked.poll(), (error: StarbucksError) => error.code === 'UPSTREAM_SECURITY_CHECK_REQUIRED' && !error.message.includes('must-not-be-saved'))
  const expired = new StarbucksQrCapture()
  expired.observe(ping, 400, { error: { code: 80035 } })
  assert.equal(expired.poll().status, 'expired')
})

test('保存失败保留已验证身份以便重试，失效或取消的会话不能保存', async () => {
  const qr = new StarbucksQrLogins(async () => ({ image: '', close: async () => {}, poll: async () => ({ status: 'verifying', authorization: { phone: '13800000000', session: { access_token: 'fixture-token', source: 'web' } } }) }))
  const started = qr.start('alice')
  await ready()
  await qr.poll('alice', started.id)
  await assert.rejects(qr.finish('alice', started.id, async () => { throw new Error('fixture disk failure') }))
  assert.equal(await qr.finish('alice', started.id, async authorization => authorization.phone), '13800000000')
  qr.cancel('alice', started.id)
  assert.throws(() => qr.finish('alice', started.id, async () => ({})), (error: StarbucksError) => error.code === 'QR_NOT_FOUND')
})

test('扫码会话隔离用户，合并并发轮询，重试保存不重复执行，取消与过期释放浏览器', async () => {
  let polls = 0, closed = 0, now = 1000
  let complete: (reply: { status: 'verifying'; authorization: { phone: string; session: { access_token: string; source: 'web' } } }) => void
  const qr = new StarbucksQrLogins(async () => ({ image: 'fixture-image', close: async () => { closed++ }, poll: () => { polls++; return new Promise(resolve => { complete = resolve }) } }), () => now)
  const one = qr.start('alice'), two = qr.start('bob')
  await ready()
  await assert.rejects(qr.poll('bob', one.id), (error: StarbucksError) => error.status === 404)
  const first = qr.poll('alice', one.id), duplicate = qr.poll('alice', one.id)
  assert.equal(polls, 1)
  complete!({ status: 'verifying', authorization: { phone: '13800000000', session: { access_token: 'fixture-secret-token', source: 'web' } } })
  const replies = await Promise.all([first, duplicate])
  assert.equal(replies[0].status, 'authorized')
  assert.ok(!JSON.stringify(replies).includes('fixture-secret-token'))
  assert.ok(!JSON.stringify(replies).includes('13800000000'))
  assert.throws(() => qr.finish('bob', one.id, async () => ({})), (error: StarbucksError) => error.status === 404)
  let saves = 0
  const save = async (authorization: { phone: string }) => { saves++; assert.equal(authorization.phone, '13800000000'); return { accountId: 'saved' } }
  assert.deepEqual(await Promise.all([qr.finish('alice', one.id, save), qr.finish('alice', one.id, save)]), [{ accountId: 'saved' }, { accountId: 'saved' }])
  assert.deepEqual(await qr.finish('alice', one.id, save), { accountId: 'saved' })
  assert.equal(saves, 1)
  now += 180001
  await assert.rejects(qr.poll('bob', two.id), (error: StarbucksError) => error.code === 'QR_EXPIRED')
  assert.equal(closed, 2)
  let opened: (browser: StarbucksQrBrowser) => void
  const delayed = new StarbucksQrLogins(() => new Promise(resolve => { opened = resolve }))
  const cancelled = delayed.start('alice')
  delayed.cancel('alice', cancelled.id)
  opened!({ image: '', poll: async () => ({ status: 'waiting' }), close: async () => { closed++ } })
  await ready()
  assert.equal(closed, 3)
})

test('扫码路由验证身份与归属，登录合并原账号，刷新和复制使用网页链路且不泄露凭证', async () => {
  process.env.CMCC_DB_ENCRYPTION_KEY ||= crypto.randomBytes(32).toString('base64')
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sbux-web-store-'))
  const qr = new StarbucksQrLogins(async () => ({ image: 'fixture-image', close: async () => {}, poll: async () => ({ status: 'verifying', authorization: { phone: '13800000000', session: { access_token: 'fixture-web-token', source: 'web' } } }) }))
  let refreshes = 0, failed = false
  const service = new StarbucksService(new StarbucksStore(folder), () => { throw new Error('不得调用旧 App 链路') }, {
    exchangeCode: async () => { throw new Error('不得离开官网浏览器重复换取授权码') },
    coupons: async () => { refreshes++; if (failed) throw new StarbucksError('查询失败', 502); return [] },
  }, qr)
  service.store.write('alice', [{ id: 'existing', phone: '13800000000', session: { access_token: 'legacy-token' }, updatedAt: '', coupons: [] }])
  const app = express(); app.use(express.json()); app.use(createStarbucksRouter(service, async req => {
    const key = req.header('x-test-user')
    if (!key) throw new StarbucksError('需要登录', 401)
    return { key, name: key }
  }))
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  const port = (server.address() as { port: number }).port
  const call = (action: string, id?: string, user = 'alice', origin?: string) => fetch(`http://127.0.0.1:${port}/auth/qr/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-starbucks-client': '1', 'x-test-user': user, ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify({ id }),
  })
  try {
    assert.equal((await call('start', undefined, '')).status, 401)
    assert.equal((await call('start', undefined, 'alice', 'https://evil.example')).status, 403)
    const started = (await (await call('start')).json()).data
    await ready()
    assert.equal((await call('status', started.id, 'bob')).status, 404)
    assert.equal((await (await call('status', started.id)).json()).data.status, 'authorized')
    const finished = await call('finish', started.id)
    assert.equal(finished.headers.get('cache-control'), 'no-store')
    const saved = await finished.json()
    assert.equal(saved.data.accountId, 'existing')
    assert.equal(saved.data.accounts.length, 1)
    assert.ok(!JSON.stringify(saved).includes('fixture-web-token'))
    assert.ok(!JSON.stringify(saved).includes('13800000000'))
    assert.equal(saved.data.identity, 'alice')
    const repeated = await (await call('finish', started.id)).json()
    assert.equal(repeated.data.accountId, 'existing')
    assert.equal(refreshes, 1, '重发保存请求不应重复查询上游')
    await service.refresh('alice', 'existing')
    assert.equal(refreshes, 2)
    failed = true
    await assert.rejects(service.refresh('alice', 'existing'))
    assert.equal(service.state('alice').accounts[0].invalidAt, undefined)
    const contents = fs.readFileSync(path.join(folder, fs.readdirSync(folder)[0]), 'utf8')
    assert.ok(!contents.includes('fixture-web-token'))
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
    fs.rmSync(folder, { recursive: true, force: true })
  }
})
