import assert from 'node:assert/strict'
import { usesCloudLogin } from '../../shared/loginPreference.js'
import { homeFailure, shouldPersistInvalidFromActivateFailure } from '../services/homeCheck.js'
import crypto from 'node:crypto'
import https from 'node:https'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { mock } from 'node:test'
import { issueYunpanBusinessTicket, yunpanSendSmsCode, decodeYunpanSmsResponse, YunpanAuthenticationExpired, YunpanTicketPermissionDenied } from '../services/yunpan10086.js'
import { buildYunpanBusinessLink, buildYunpanGlobalUrl, buildYunpanQqtUrl, exchangeYunpanGlobalToken, ensureYunpanGlobalToken, YunpanGlobalLoginUnconfirmed } from '../services/yunpanSso.js'
import { toAccountSummary, recordAccountYunpanVerification, type AccountRecord, type YunpanSessionRecord } from '../services/accountsStore.js'
import { maintainCredentialChannels } from '../services/credentialMaintenance.js'
import { channelTotals } from '../../shared/maintenance.js'
import { encryptJson, decryptJson } from '../services/cryptoBox.js'
import type { EncryptedCredentialRow } from '../services/credentialsStore.js'

const SMS_KEY = 'h7DLzCTAjn+altjy2a9E9FSt7AC6pmx1'
const LEGACY_KEY = 'UqEZkrjCKfa02pP6jntzFmkzOz86zHUC'
function encrypt(value: unknown, key: string) {
  const iv = Buffer.alloc(16, 1)
  const cipher = crypto.createCipheriv('aes-256-cbc', Buffer.from(key), iv)
  return JSON.stringify(Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final()]).toString('base64'))
}
function decrypt(raw: string, key: string) {
  const buffer = Buffer.from(JSON.parse(raw), 'base64')
  const decipher = crypto.createDecipheriv('aes-256-cbc', Buffer.from(key), buffer.subarray(0, 16))
  return JSON.parse(Buffer.concat([decipher.update(buffer.subarray(16)), decipher.final()]).toString())
}
type Call = { url: URL; headers: Record<string, string>; body: string }
const calls: Call[] = []
let responses: Array<{ status?: number; body: unknown; headers?: Record<string, string | string[]> }> = []
const transport = mock.method(https, 'request', ((url: string, options: { headers: Record<string, string> }, callback: (res: unknown) => void) => {
  const request = new EventEmitter() as EventEmitter & { getHeaders: () => object; setTimeout: () => void; write: (data: string) => void; end: () => void }
  let body = ''
  request.getHeaders = () => options.headers
  request.setTimeout = () => undefined
  request.write = (data) => { body += data }
  request.end = () => {
    calls.push({ url: new URL(url), headers: options.headers, body })
    const response = responses.shift()
    assert.ok(response, 'Unexpected upstream request; tests must never use live network')
    queueMicrotask(() => callback(Object.assign(Readable.from([typeof response.body === 'string' ? response.body : JSON.stringify(response.body)]), {
      statusCode: response.status || 200, headers: response.headers || {},
    })))
  }
  return request
}) as unknown as typeof https.request)
const session = { account: '138****0000', completeAccount: '13800000000', authorization: 'Basic ' + Buffer.from('mobile:13800000000:test-only-session').toString('base64'),
  secretKey: 'must-not-send', routerInfo: [{ modName: 'user', httpsUrl: 'https://yun.139.com.evil.example/user' }] }
const success = { success: true, code: '0000', data: { token: 'fresh-test-ticket' } }
try {
  const stamp = new Date().toISOString()
  const rec: AccountRecord = { id: 'verification-only-test', phone: session.completeAccount,
    createdAt: stamp, updatedAt: stamp, yunpanSession: session, yunpanSessionUpdatedAt: stamp }
  for (const lastLoginMethod of ['cmcc_sms', 'cmcc_qr', 'manual_cookie']) {
    assert.equal(usesCloudLogin({ ...rec, lastLoginMethod }), false)
  }
  assert.equal(usesCloudLogin({ ...rec, lastLoginMethod: 'yunpan', cookieSource: 'sms' }), true)
  assert.equal(usesCloudLogin({ ...rec, cookieSource: 'qr' }), false)
  assert.equal(usesCloudLogin(rec), true)
  for (const [status, code] of [[302, 'HOME_REDIRECT'], [200, 'HOME_PARSE_FAILED'], [403, 'HOME_FORBIDDEN']] as const) {
    assert.equal(homeFailure(status).errorCode, code)
    assert.equal(shouldPersistInvalidFromActivateFailure({ status, message: homeFailure(status).message }), false)
  }
  assert.equal(toAccountSummary({ ...rec, cookieCheckedAt: stamp }).cookieCheckedAt, stamp)
  const previousKey = process.env.CMCC_DB_ENCRYPTION_KEY
  process.env.CMCC_DB_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64')
  try {
    const priorCheck = '2026-01-01T00:00:00.000Z'
    let stored = encryptJson({ ...session, checkedAt: priorCheck })
    let writes = 0
    const store = {
      getEncryptedCredentialRow: async () => ({ yunpanSessionEnc: stored,
        yunpanSessionUpdatedAt: new Date(stamp) } as EncryptedCredentialRow),
      compareAndSwapYunpanSession: async (_id: string, previous: string, next: string) => {
        assert.equal(previous, stored)
        stored = next; writes += 1; return true
      },
    }
    await recordAccountYunpanVerification(rec, false, store)
    let restored = decryptJson<YunpanSessionRecord>(stored)
    assert.ok(restored.invalidAt)
    assert.equal(restored.checkedAt, priorCheck)
    assert.equal(restored.authorization, session.authorization)
    assert.equal(toAccountSummary({ ...rec, yunpanSession: restored }).yunpanSessionInvalidAt, restored.invalidAt)
    await recordAccountYunpanVerification(rec, true, store)
    restored = decryptJson<YunpanSessionRecord>(stored)
    assert.ok(restored.checkedAt)
    assert.equal(restored.invalidAt, undefined, 'A successful check clears only cloud expiry')
    assert.equal(writes, 2)
    stored = encryptJson({ ...session, authorization: 'new-login' })
    await recordAccountYunpanVerification(rec, false, store)
    assert.equal(writes, 2, 'An older result cannot mark a newly logged-in session invalid')
    stored = encryptJson(session)
    await recordAccountYunpanVerification({ ...rec, yunpanSessionUpdatedAt: '2000-01-01T00:00:00Z' }, false, store)
    assert.equal(writes, 2, 'Same authorization with a different login generation is also protected')
  } finally {
    if (previousKey === undefined) delete process.env.CMCC_DB_ENCRYPTION_KEY
    else process.env.CMCC_DB_ENCRYPTION_KEY = previousKey
  }
  for (const scenario of ['success', 'expired', 'permission-denied', 'network', 'target-error']) {
    const checks: boolean[] = []
    let tokenSaves = 0
    const dependencies = {
      exchangeYunpanGlobalToken: async (_session: YunpanSessionRecord, onAuthenticated?: () => Promise<void>) => {
        if (scenario === 'expired') throw new YunpanAuthenticationExpired()
        if (scenario === 'permission-denied') throw new YunpanTicketPermissionDenied()
        if (scenario === 'network') throw new Error('upstream 403')
        await onAuthenticated?.()
        if (scenario === 'target-error') throw new Error('target unavailable')
        return 'mock-token'
      },
      recordAccountYunpanVerification: async (_rec: AccountRecord, valid: boolean) => { checks.push(valid) },
      setAccountQqtToken: async () => { tokenSaves += 1; return rec },
      touchAccountQqtTokenCheckedAt: async () => rec,
      getAccountById: async () => ({ ...rec, qqtAccessToken: 'mock-token' }),
    }
    if (scenario === 'success') await ensureYunpanGlobalToken(rec, true, dependencies)
    else await assert.rejects(ensureYunpanGlobalToken(rec, true, dependencies))
    const expectedChecks = { expired: [false], success: [true], 'target-error': [true] }
    assert.deepEqual(checks, expectedChecks[scenario as keyof typeof expectedChecks] ?? [])
    assert.equal(tokenSaves, scenario === 'success' ? 1 : 0)
    if (scenario === 'success') {
      checks.length = 0
      await ensureYunpanGlobalToken({ ...rec, yunpanSession: { ...session, checkedAt: stamp, invalidAt: stamp },
        qqtAccessToken: 'old-token', qqtAccessTokenCheckedAt: stamp }, false, dependencies)
      assert.deepEqual(checks, [], 'Valid cached QQT credentials remain independent of cloud expiry')
    }
  }
  // 从云盘适配器先加载，默认的旧会话状态查询遇到不确定结果必须停止。
  const stale = { ...rec, qqtAccessToken: 'cached-token', qqtAccessTokenCheckedAt: '2020-01-01T00:00:00.000Z' }
  for (const [reply, error] of [
    [{ status: 503, body: { status: '1' } }, /暂不可查询/],
    [{ status: 200, body: 'invalid' }, /响应异常/],
    [{ status: 200, body: { status: '0', msg: '忙' } }, /未确认/],
    [{ status: 200, body: { status: 1 } }, /未确认/],
  ] as const) {
    calls.length = 0
    responses = [reply]
    await assert.rejects(ensureYunpanGlobalToken(stale), error)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url.pathname, '/2016tyjf/xhmqqthy/checkLoginStatus.action')
    assert.equal(calls[0].headers.Cookie, 'access_token=cached-token')
  }
  for (const scenario of ['valid', 'expired', 'network', 'new-login']) {
    const order: string[] = []
    const cached = { ...rec, qqtAccessToken: 'cached-token', qqtAccessTokenCheckedAt: '2020-01-01T00:00:00.000Z' }
    const deps = {
      isAuthenticated: async () => {
        order.push('validate')
        if (scenario === 'network') throw new Error('upstream unavailable')
        return scenario !== 'expired'
      },
      exchangeYunpanGlobalToken: async () => { order.push('exchange'); return 'new-token' },
      recordAccountYunpanVerification: async () => {},
      getAccountById: async () => scenario === 'new-login' ? { ...cached, qqtAccessToken: 'new-interactive-token' } : cached,
      setAccountQqtToken: async () => { order.push('save'); return cached },
      touchAccountQqtTokenCheckedAt: async () => { order.push('touch'); return cached },
    }
    if (scenario === 'network' || scenario === 'new-login') await assert.rejects(ensureYunpanGlobalToken(cached, false, deps))
    else await Promise.all(Array.from({ length: 4 }, () => ensureYunpanGlobalToken(cached, false, deps)))
    assert.deepEqual(order, scenario === 'valid' ? ['validate', 'touch'] :
      scenario === 'expired' ? ['validate', 'exchange', 'save', 'touch'] : ['validate'])
  }
  for (const scenario of ['network', 'expired', 'new-login']) {
    const order: string[] = []
    const deps = {
      exchangeYunpanGlobalToken: async () => {
        order.push('direct')
        if (scenario === 'network') throw new Error('network failed')
        if (scenario === 'expired') throw new YunpanAuthenticationExpired()
        throw new YunpanGlobalLoginUnconfirmed()
      },
      recordAccountYunpanVerification: async () => {},
      setAccountQqtToken: async () => { order.push('save-token'); return rec },
      touchAccountQqtTokenCheckedAt: async () => rec,
      getAccountById: async () => scenario === 'new-login'
        ? { ...rec, yunpanSession: { ...session, authorization: 'new-login' } } : rec,
      setAccountCookie: async () => rec,
      setAccountActivationInfo: async () => rec,
    }
    await assert.rejects(ensureYunpanGlobalToken(rec, true, deps))
    assert.deepEqual(order, ['direct'])
  }
  for (const cloudOk of [true, false]) {
    for (const cmccOk of [true, false]) {
      const order: string[] = []
      const result = await maintainCredentialChannels({ hasYunpan: true,
        maintainYunpan: async () => { order.push('cloud'); return { status: cloudOk ? 'success' : 'failed', message: 'cloud' } },
        maintain10086: async () => { order.push('10086'); return { status: cmccOk ? 'success' : 'failed', message: '10086' } },
      })
      assert.deepEqual(order, ['cloud', '10086'])
      assert.equal(result.status, cloudOk && cmccOk ? 'success' : 'failed')
      const counts = channelTotals([result])
      assert.equal(counts.find(c => c.key === 'home')?.failed, Number(!cmccOk))
      assert.equal(counts.find(c => c.key === 'cloud')?.success, Number(cloudOk))
    }
  }
  const homeOnly = await maintainCredentialChannels({ hasYunpan: false,
    maintainYunpan: async () => { throw new Error('Should not run') },
    maintain10086: async () => ({ status: 'success', message: '10086-only' }),
  })
  assert.equal(homeOnly.status, 'success')
  for (const reason of ['暂无权限', '05050006', '180000', '渠道受限', 'HTTP 403']) {
    let attempts = 0
    const denied = await maintainCredentialChannels({ hasYunpan: true,
      maintainYunpan: async () => ({ status: 'failed', message: reason + ' secret-test', verified: true }),
      maintain10086: async () => { attempts++; throw new Error('unexpected') },
    })
    assert.equal(attempts, 0)
    assert.equal(denied.status, 'failed')
    assert.doesNotMatch(denied.message, /secret-test/)
    const totals = channelTotals([homeOnly, denied, { status: 'running' }, { status: 'success', message: 'old' }])
    assert.equal(totals.length, 6)
    assert.equal(totals.find(c => c.key === 'member')?.failed, 1)
    assert.equal(totals.find(c => c.key === 'home')?.skipped, 1)
    for (const row of totals) assert.equal(row.success + row.failed + row.skipped, 2)
  }
  const summary = toAccountSummary({ id: 'test-account', phone: session.completeAccount,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    yunpanSession: session, lastLoginMethod: 'yunpan', lastLoginAt: new Date().toISOString() })
  assert.equal(summary.hasCookie, false)
  assert.equal(summary.hasYunpanSession, true)
  assert.equal(summary.cookieExpireAt, undefined, 'Yunpan login must not fabricate CK expiry')
  assert.equal(summary.cookieTtlSeconds, undefined)
  responses = [{ body: success }]
  await issueYunpanBusinessTicket(session, '001003')
  assert.deepEqual(JSON.parse(calls.at(-1)!.body), { toSourceId: '001003' })
  assert.equal(calls.at(-1)!.url.hostname, 'user-njs.yun.139.com')
  assert.equal(calls.at(-1)!.headers.Authorization, session.authorization)
  assert.equal(calls.at(-1)!.headers.Origin, 'mcloudlocal://yun.139.com')
  assert.equal(calls.at(-1)!.headers['x-huawei-channelSrc'], '10252400')
  assert.equal(calls.at(-1)!.headers['x-MM-Source'], '001')
  assert.match(calls.at(-1)!.headers['User-Agent'], /MCloudApp\/13\.4\.1/)
  await assert.rejects(issueYunpanBusinessTicket(session, '017018' as never), /Unexpected upstream request/)
  responses = [{ body: { success: false, code: '1010010015' } }]
  await assert.rejects(issueYunpanBusinessTicket(session, '001003'), YunpanAuthenticationExpired)
  for (const header of ['mcloud-skey', 'mcloud-sign', 'hcy-cool-flag']) assert.equal(calls.at(-1)!.headers[header], undefined)
  for (const body of [{ success: false, data: { token: 'untrusted' } }, { ...success, code: 'error' }, { ...success, data: { token: 'untrusted', resultCode: 'error' } }]) {
    responses = [{ body }]
    await assert.rejects(issueYunpanBusinessTicket(session, '001216'))
  }
  assert.throws(() => buildYunpanGlobalUrl('test', 'https://evil.example'))
  const global = new URL(buildYunpanGlobalUrl('special+a/b=='))
  assert.equal(global.searchParams.get('token'), 'special+a/b==')
  assert.equal(global.searchParams.get('targetSourceId'), '001191')
  assert.equal(global.searchParams.get('backUrl'), 'https://qqt.cmicrwx.cn/2016tyjf/xdractivity?sspId=66050')
  const zone = new URL(buildYunpanQqtUrl('special+a/b==', 'zone'))
  assert.equal(zone.searchParams.get('backUrl'), 'https://qqt.cmicrwx.cn/2016tyjf/xhmqqthy/res/wap/index2.html?sspId=75983')
  assert.equal(zone.searchParams.get('targetSourceId'), '001191')

  responses = [{ body: success }]
  calls.length = 0
  await buildYunpanBusinessLink(session, 'global')
  assert.deepEqual(JSON.parse(calls.at(-1)!.body), { toSourceId: '001003' })

  responses = [{ body: success }, { body: { header: { status: '200' }, data: { token: 'cloud-business-token' } } },
    { body: { header: { status: '200' }, data: { tmpToken: 'capp-only-temp-ticket' } } }]
  calls.length = 0
  const capp = await buildYunpanBusinessLink(session, 'capp')
  assert.deepEqual(calls.map(c => c.url.pathname), ['/user/querySpecTokenV2', '/uniphone/user/tokenValidate', '/uniphone/user/getRcsToken'])
  assert.deepEqual(JSON.parse(calls[0].body), { toSourceId: '001216' })
  assert.deepEqual(JSON.parse(calls[1].body), { token: 'fresh-test-ticket', version: '1.2', pintype: 5 })
  assert.deepEqual(JSON.parse(calls[2].body), { targetSourceId: '001304', token: 'cloud-business-token' })
  const cappParams = new URLSearchParams(new URL(capp.ssoUrl).hash.slice(3))
  assert.equal(cappParams.get('token'), 'capp-only-temp-ticket')
  assert.equal(cappParams.get('targetSourceId'), '001304')
  responses = [{ body: success }]
  const phone = await buildYunpanBusinessLink(session, 'cloudphone')
  assert.equal(new URLSearchParams(new URL(phone.ssoUrl).hash.slice(3)).get('channelSrc'), '02207')
  responses = [{ body: success }, { body: { header: { status: '403' }, data: { token: 'not-valid' } } }]
  await assert.rejects(buildYunpanBusinessLink(session, 'capp'))
  assert.equal(responses.length, 0)

  calls.length = 0
  assert.equal((await yunpanSendSmsCode({ phone: session.completeAccount })).ok, false)
  assert.equal(calls.length, 0, 'No proof must not send SMS')
  responses = [{ body: encrypt({ success: false, code: '01000019' }, LEGACY_KEY) }, { body: encrypt({ success: true, code: '0000' }, LEGACY_KEY) }]
  assert.equal((await yunpanSendSmsCode({ phone: session.completeAccount, puzzleVerifyCode: 'test-only-proof' })).ok, true)
  assert.equal(calls.length, 2)
  const original = decrypt(calls[0].body, SMS_KEY)
  assert.deepEqual(decrypt(calls[1].body, LEGACY_KEY), original, 'Compatibility uses the same proof and random')
  assert.equal(original.puzzleVerfycode, 'test-only-proof')
  assert.equal(original.reqType, '3')
  assert.equal(calls[0].headers['mcloud-skey'], undefined)
  for (const rejection of [{ body: encrypt({ success: false, code: '200059552' }, LEGACY_KEY) },
    { body: { success: false, code: '01000019' } }, { status: 503, body: encrypt({ success: false, code: '01000019' }, LEGACY_KEY) }]) {
    calls.length = 0; responses = [rejection]
    assert.equal((await yunpanSendSmsCode({ phone: session.completeAccount, puzzleVerifyCode: 'test-only-proof' })).ok, false)
    assert.equal(calls.length, 1, 'Business errors and HTTP errors must not resend SMS')
  }
  assert.equal(decodeYunpanSmsResponse('<html>error</html>').encoding, 'unrecognized')

  responses = [{ body: { success: false, code: '1010010015' } }]
  await assert.rejects(exchangeYunpanGlobalToken(session), YunpanAuthenticationExpired,
    'SSO must preserve explicit Yunpan expiry before navigation')

  for (const body of [
    { success: false, code: '05050006', message: '暂无权限' },
    { success: false, code: '05010048' },
    { success: false, code: '0000', data: { resultCode: '05050006' } },
  ]) {
    calls.length = 0
    responses = [{ body }]
    let cloudVerified = false
    await assert.rejects(exchangeYunpanGlobalToken(session, async () => { cloudVerified = true }),
      { name: YunpanTicketPermissionDenied.name, message: /暂无权限/ })
    assert.equal(cloudVerified, false)
    assert.deepEqual(calls.map(call => call.url.pathname), ['/user/querySpecTokenV2'])
  }

  calls.length = 0
  let cloudVerified = false
  responses = [
    { body: success },
    { status: 302, body: '', headers: { location: 'https://qqt.cmicrwx.cn/2016tyjf/xhmqqthy/res/wap/xdrNormal.html', 'set-cookie': ['access_token=fresh-global-token; Path=/; Secure'] } },
    { status: 200, body: '<html>global home</html>', headers: { 'set-cookie': ['JSESSIONID=test-session; Path=/'] } },
    { status: 200, body: { status: '1' } },
  ]
  let capturedQqtCookie = ''
  assert.equal(await exchangeYunpanGlobalToken(session, async () => { cloudVerified = true }, cookie => { capturedQqtCookie = cookie }), 'fresh-global-token')
  assert.equal(cloudVerified, true, 'A successful ticket request marks the cloud session as verified')
  assert.match(capturedQqtCookie, /access_token=fresh-global-token/)
  assert.match(capturedQqtCookie, /JSESSIONID=test-session/)
  assert.deepEqual(calls.map(call => call.url.pathname), [
    '/user/querySpecTokenV2',
    '/2016tyjf/xhmqqthy/new/ssoTokenLogin.action',
    '/2016tyjf/xhmqqthy/res/wap/xdrNormal.html',
    '/2016tyjf/xhmqqthy/checkLoginStatus.action',
  ])
  assert.match(calls[2].headers.Cookie, /access_token=fresh-global-token/)
  assert.match(calls[3].headers.Cookie, /JSESSIONID=test-session/)
  assert.equal(calls[3].headers['X-Requested-With'], 'XMLHttpRequest')

  // 新换票会话允许数字状态 1，拒绝 HTTP 错误、非法 JSON 以及业务失败。
  for (const reply of [{ status: 200, body: { status: 1 } }, { status: 500, body: { status: '1' } },
    { status: 200, body: 'invalid' }, { status: 200, body: { status: '0' } }]) {
    responses = [
      { body: success },
      { body: '', headers: { 'set-cookie': ['access_token=synthetic; Path=/; Secure'] } },
      reply,
    ]
    if (typeof reply.body !== 'string' && reply.body.status === 1) {
      assert.equal(await exchangeYunpanGlobalToken(session), 'synthetic')
    } else {
      await assert.rejects(exchangeYunpanGlobalToken(session), YunpanGlobalLoginUnconfirmed)
    }
    assert.equal(responses.length, 0)
  }

  responses = [
    { body: success },
    { status: 302, body: '', headers: { location: 'https://qqt.cmicrwx.cn/2016tyjf/xhmqqthy/res/wap/xdrNormal.html' } },
    { status: 200, body: '<html>global home</html>' },
    { status: 200, body: { status: '0' } },
  ]
  await assert.rejects(exchangeYunpanGlobalToken(session), YunpanGlobalLoginUnconfirmed)

  responses = [
    { body: success },
    { status: 302, body: '', headers: { location: 'https://evil.example.test/steal' } },
  ]
  await assert.rejects(exchangeYunpanGlobalToken(session), /非官方跳转地址/)
  console.log('yunpan-sso-unit: ok (mock transport and direct HTTP SSO only)')
} finally { transport.mock.restore() }
