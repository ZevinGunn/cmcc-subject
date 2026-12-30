import assert from 'node:assert/strict'
import { issueQqtBusinessTicket, issueAccountQqtTicket, isQqtTokenAuthenticated, collect10086CookieByQqtTicket, buildQqt10086Url, buildAccountCloudLink, QqtTicketEmpty, __test__ } from '../services/qqtSso.js'
import { YunpanAuthenticationExpired } from '../services/yunpan10086.js'
import { recover10086CookieByYunpan, shouldRecover10086CookieByYunpan } from '../services/cmccCookieRecovery.js'
import { buildAccountQqtZoneLink } from '../services/qqtZoneLink.js'
import { createSsoCookieMeta, type AccountRecord } from '../services/accountsStoreDb.js'
import type { HttpResponse, httpsRequestText } from '../services/cmccHttp.js'

const phone = '13800000000'
const expiry = new Date(Date.now() + 90 * 60_000).toUTCString()
const response = (bodyText = '', statusCode = 200, headers: HttpResponse['headers'] = {}): HttpResponse =>
  ({ bodyText, statusCode, headers, bodyBuffer: Buffer.from(bodyText) })
const record: AccountRecord = { id: 'sso-mock-only', phone, qqtAccessToken: 'mock-global', qqtSessionCookie: 'access_token=mock-global; JSESSIONID=mock-session', cookie: 'old-cookie',
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  yunpanSession: { account: phone, completeAccount: phone, authorization: 'mock-only-authorization' },
  lastLoginMethod: 'yunpan' }

for (const scenario of ['valid-10086', 'expired-10086', 'rejected-10086', 'invalid-marked-10086',
  'both-expired', 'no-credentials', '10086-only', 'yunpan-only', 'network-fallback',
  'network-with-expired-yunpan', 'yunpan-network', 'link-fallback', 'disabled'] as const) {
  const order: string[] = []
  const expired = ['expired-10086', 'both-expired', 'network-with-expired-yunpan'].includes(scenario)
  const rec = { ...record,
    cookie: ['no-credentials', 'yunpan-only'].includes(scenario) ? undefined : record.cookie,
    cookieExpireAt: expired ? '2020-01-01T00:00:00.000Z' : new Date(Date.now() + 3600000).toISOString(),
    cookieInvalidAt: scenario === 'invalid-marked-10086' ? new Date().toISOString() : undefined,
    yunpanSession: ['no-credentials', '10086-only'].includes(scenario) ? undefined : record.yunpanSession,
    disabledAt: scenario === 'disabled' ? new Date().toISOString() : undefined,
  }
  const result = await buildAccountQqtZoneLink(rec, {
    validate10086: async cookie => {
      order.push('validate-10086')
      assert.equal(cookie, record.cookie)
      if (scenario.startsWith('network-')) throw new Error('mock DNS failure')
      if (scenario === 'rejected-10086') return { ok: false, status: 302 }
      return { ok: true, status: 200, cookie: 'refreshed-mock-cookie', cookieUpdated: true }
    },
    build10086: async args => {
      order.push('10086-link')
      assert.equal(args.cmccCookie, 'refreshed-mock-cookie')
      if (scenario === 'link-fallback') return { ok: false, status: 503 }
      return { ok: true, ssoUrl: 'https://qqt.cmicrwx.cn/?token=mock-cmcc-ticket' }
    },
    buildYunpan: async (_rec, target) => {
      order.push('yunpan-link')
      assert.equal(target, 'zone')
      if (['both-expired', 'network-with-expired-yunpan'].includes(scenario)) throw new YunpanAuthenticationExpired()
      if (scenario === 'yunpan-network') throw new Error('mock timeout')
      return { ssoUrl: 'https://qqt.cmicrwx.cn/?token=mock-cloud-ticket', source: 'fresh-yunpan-sso', generatedAt: '', target }
    },
  })
  if (['valid-10086', 'expired-10086', 'invalid-marked-10086', 'yunpan-only', 'rejected-10086', 'network-fallback', 'link-fallback'].includes(scenario)) {
    assert.equal(result.source, 'fresh-yunpan-sso')
    assert.deepEqual(order, ['yunpan-link'], '云盘会话有效时应优先签发当前 QQT 目标票据')
  } else if (scenario === '10086-only') {
    assert.equal(result.source, 'fresh-cmcc-sso')
    assert.deepEqual(order, ['validate-10086', '10086-link'], '没有云盘会话时保留 10086 回退链路')
  } else if (scenario === 'yunpan-network') {
    assert.equal(result.source, 'fresh-cmcc-sso')
    assert.deepEqual(order, ['yunpan-link', 'validate-10086', '10086-link'])
  } else if (scenario === 'disabled') {
    assert.equal(result.status, 403)
    assert.deepEqual(order, [])
  } else if (['both-expired', 'network-with-expired-yunpan'].includes(scenario)) {
    assert.equal(result.ok, false)
    assert.equal(result.status, 410)
    assert.equal(result.errorCode, 'YUNPAN_SESSION_EXPIRED')
  } else if (scenario === 'no-credentials') {
    assert.equal(result.ok, false)
    assert.equal(result.status, 410)
    assert.equal(result.errorCode, 'COOKIE_INVALID')
  } else {
    assert.equal(result.ok, false)
    assert.equal(result.status, 502)
    assert.equal(result.errorCode, 'UPSTREAM_ERROR', 'An upstream failure must not be reported as CK expiry')
  }
}

{
  const order: string[] = []
  const result = await buildAccountQqtZoneLink(record, 'xingdong', {
    validate10086: async () => ({ ok: true, status: 200, cookie: 'refreshed-mock-cookie', cookieUpdated: true }),
    build10086: async () => {
      order.push('10086-link')
      return { ok: true, ssoUrl: 'https://qqt.cmicrwx.cn/2016tyjf/xhmqqthy/new/ssoTokenLogin.action?token=mock-cmcc-ticket&backUrl=old' }
    },
    buildYunpan: async () => {
      order.push('yunpan-link')
      return { ssoUrl: 'https://qqt.cmicrwx.cn/2016tyjf/xhmqqthy/new/ssoTokenLogin.action?token=mock-cloud-ticket&targetSourceId=001191&enableShare=1&backUrl=https%3A%2F%2Fqqt.cmicrwx.cn%2F2016tyjf%2Fxdractivity%3FsspId%3D66050', source: 'fresh-yunpan-sso', generatedAt: '', target: 'xingdong' }
    },
  })
  assert.equal(result.source, 'fresh-yunpan-sso')
  assert.equal(new URL(result.ssoUrl!).searchParams.get('backUrl'), 'https://qqt.cmicrwx.cn/2016tyjf/xdractivity?sspId=66050')
  assert.deepEqual(order, ['yunpan-link'])
}

let calls: Parameters<typeof httpsRequestText>[0][] = []
let queue: HttpResponse[] = []
const request: typeof httpsRequestText = async args => {
  calls.push(args)
  const next = queue.shift()
  assert.ok(next, 'Unexpected upstream call; no live network is allowed')
  return next
}
queue = [response(JSON.stringify({ status: '1', data: 'mock-new-ticket' }))]
assert.equal(await issueQqtBusinessTicket('mock-global', '017018', request), 'mock-new-ticket')
assert.equal(calls[0].body, 'targetid=017018')
assert.equal(calls[0].headers?.Cookie, 'access_token=mock-global')
assert.match(calls[0].headers?.['Content-Type'] || '', /form-urlencoded/)
for (const payload of [{ status: 1, data: 'wrong' }, { status: '0', data: 'wrong' }, { status: '1', data: {} }, { status: '1', data: '' }]) {
  queue = [response(JSON.stringify(payload))]
  await assert.rejects(issueQqtBusinessTicket('mock-global', '001216', request))
}
queue = [response(JSON.stringify({ status: '1', data: '' }))]
await assert.rejects(issueQqtBusinessTicket('mock-global', '001216', request), QqtTicketEmpty)
calls = []
queue = [response('{"status":"1","data":""}'), response('{"status":"1","data":{"token":"fallback-wx-ticket"}}')]
assert.equal(await issueQqtBusinessTicket('mock-global', '017018', request), 'fallback-wx-ticket')
assert.equal(calls.length, 2)
assert.ok(calls[1].url.endsWith('/getCmpSSOParam.action'))
assert.equal(calls[1].body, 'channelCode=66050&levelPass=false')
assert.ok(calls[1].headers?.Referer?.includes('sspId=66050'))
for (const fallback of [response('{"status":"1","data":{"token":""}}'),
  response('{"status":"0"}'), response('<html>upstream unavailable</html>', 502),
  response('{"status":"1","data":{"token":"bad;ticket"}}')]) {
  queue = [response('{"status":"1","data":""}'), fallback]
  await assert.rejects(issueQqtBusinessTicket('mock-global', '017018', request))
  assert.equal(queue.length, 0, 'Fallback must be bounded to one request')
}
for (const target of ['cloudphone', 'capp'] as const) {
  const order: string[] = []
  const deps = {
    buildYunpan: async (_rec: AccountRecord, destination: 'cloudphone' | 'capp' | 'global') => {
      order.push(`yunpan:${destination}`)
      return { ssoUrl: 'https://cloud.139.com/#/?token=mock', source: 'fresh-yunpan-sso', generatedAt: '', target: destination }
    },
    issueQqt: async () => { order.push('qqt'); return 'qqt-ticket' },
    buildCloud: async (_ticket: string, destination: 'cloudphone' | 'capp', channel?: string) => {
      order.push(`${destination}:${channel}`)
      return { ssoUrl: 'https://cloud.139.com/#/?token=mock', source: 'fresh-yunpan-sso', generatedAt: '', target: destination }
    },
  }
  assert.equal((await buildAccountCloudLink(record, target, deps)).source, 'fresh-yunpan-sso')
  assert.deepEqual(order, [`yunpan:${target}`], 'Cloud accounts must never depend on their cached QQT token')
  order.length = 0
  assert.equal((await buildAccountCloudLink({ ...record, yunpanSession: undefined }, target, deps)).source, 'fresh-qqt-sso')
  assert.deepEqual(order, ['qqt', `${target}:02190`], 'QQT-only accounts retain their existing supported route')
  order.length = 0
  await assert.rejects(buildAccountCloudLink(record, target, { ...deps, buildYunpan: async () => {
    throw new YunpanAuthenticationExpired()
  } }), YunpanAuthenticationExpired)
  assert.deepEqual(order, [], 'Expired cloud credentials must not silently fall back to unrelated cached tokens')
  await assert.rejects(buildAccountCloudLink({ ...record, disabledAt: 'now' }, target, deps), /禁用/)
  assert.deepEqual(order, [])
}
await assert.rejects(issueQqtBusinessTicket('mock;other=bad', '017018', request))
await assert.rejects(issueQqtBusinessTicket('mock', '001191' as '017018', request))
const link = new URL(buildQqt10086Url('a+b/=='))
assert.equal(link.searchParams.get('net_token'), 'a+b/==')
assert.equal(link.searchParams.get('netUniBackUrl'), 'https://wx.10086.cn/website/spa/main/newHome')

let issued = 0
let renewed = 0
const renewing = { issue: async () => { issued++; throw new __test__.QqtTicketRejected('mock rejection') },
  renew: async (rec: AccountRecord) => { renewed++; return { ...rec, qqtAccessToken: 'mock-renewed' } } }
await assert.rejects(issueAccountQqtTicket(record, '017018', renewing))
assert.equal(issued, 2, 'Authentication recovery must be bounded to one renewal')
assert.equal(renewed, 1)
renewed = 0
await assert.rejects(issueAccountQqtTicket(record, '017018', { ...renewing, issue: async () => { throw new Error('network failed') } }))
assert.equal(renewed, 0, 'Network failures must not renew credentials')
await assert.rejects(issueAccountQqtTicket({ ...record, disabledAt: 'now' }, '017018', renewing))
for (const authenticated of [true, false]) {
  renewed = 0; let attempts = 0
  const deps = { ...renewing, isAuthenticated: async () => authenticated,
    issue: async () => { attempts++; if (attempts === 1) throw new QqtTicketEmpty(); return 'fresh-ticket' } }
  if (authenticated) await assert.rejects(issueAccountQqtTicket(record, '017018', deps), QqtTicketEmpty)
  else assert.equal(await issueAccountQqtTicket(record, '017018', deps), 'fresh-ticket')
  assert.equal(renewed, authenticated ? 0 : 1)
}
for (const payload of [{ status: '1', msg: '已登录' }, { status: '0', msg: '未登录' }, { status: '0', msg: '活动繁忙' }]) {
  queue = [response(JSON.stringify(payload))]
  if (payload.msg === '活动繁忙') await assert.rejects(isQqtTokenAuthenticated('mock-global', request))
  else assert.equal(await isQqtTokenAuthenticated('mock-global', request), payload.status === '1')
}

// 从全球通适配器先加载，保留对外导出、请求参数、网络错误与未确认状态。
const transportFailure = new Error('mock network failure')
await assert.rejects(isQqtTokenAuthenticated('mock-token', async args => {
  assert.equal(args.method, 'GET')
  assert.equal(args.timeoutMs, 12000)
  assert.equal(args.headers?.Cookie, 'access_token=mock-token')
  assert.equal(args.headers?.['X-Requested-With'], 'XMLHttpRequest')
  assert.equal(args.url, 'https://qqt.cmicrwx.cn/2016tyjf/xhmqqthy/checkLoginStatus.action')
  assert.equal(args.headers?.Referer, 'https://qqt.cmicrwx.cn/2016tyjf/xhmqqthy/res/wap/xdrNormal.html')
  throw transportFailure
}), (error: unknown) => error === transportFailure)

const home = (identity = phone) => response(`var user = ${JSON.stringify({ telephone: identity, csrf: 'mock-csrf' })}; var serverTime = 1;`)
const issuedCookies = response('', 302, { location: '/website/spa/main/newHome', 'set-cookie': [
  `shareToken=mock-share; path=/; expires=${expiry}; httponly`, `d.sid=mock-sid; path=/; expires=${expiry}; httponly`,
  'access_token=foreign; Domain=evil.example; Path=/', 'narrow=value; Path=/activity',
] })
const activate = async () => ({ ok: true, decrypted: JSON.stringify({ status: 0, data: { resultCode: '0000', resultData: { tariffPackages: '模拟套餐' } } }) })
function setup(homeResponse = home()) { calls = []; queue = [issuedCookies, homeResponse, homeResponse] }
setup()
const collected = await collect10086CookieByQqtTicket({ ticket: 'mock-new-ticket', phone }, { request, activate })
assert.equal(collected.cookie, 'shareToken=mock-share; d.sid=mock-sid')
assert.equal(collected.cookieExpireAt, new Date(expiry).toISOString())
assert.equal(calls[0].headers?.Cookie, undefined, 'SSO must not reuse any old cookie')
assert.equal(calls[1].headers?.Cookie?.includes('access_token'), false, 'QQT cookie must not leak into WX requests')
assert.ok(calls.every(call => new URL(call.url).hostname === 'wx.10086.cn'))
setup(home('13900000000'))
await assert.rejects(collect10086CookieByQqtTicket({ ticket: 'mock', phone }, { request, activate }), /身份/)
setup(home('138****0000'))
assert.ok((await collect10086CookieByQqtTicket({ ticket: 'mock', phone }, { request, activate })).cookie)
assert.equal(__test__.matchesSsoPhone('138****9999', phone), false)
assert.equal(__test__.matchesSsoPhone('***********', phone), false)
assert.equal(__test__.matchesSsoPhone(undefined, phone), false)
assert.equal(__test__.matchesSsoPhone('', ''), false)
setup()
await assert.rejects(collect10086CookieByQqtTicket({ ticket: 'mock', phone }, { request, activate: async () => ({ ok: true, decrypted: '{"status":0,"data":{"resultCode":"FAIL"}}' }) }), /核心查询/)
queue = [response('', 302, { location: 'https://evil.example/?token=mock' })]
await assert.rejects(collect10086CookieByQqtTicket({ ticket: 'mock', phone }, { request, activate }), /非官方/)
for (const url of ['http://wx.10086.cn/', 'https://wx.10086.cn.evil.example/', 'https://user:password@wx.10086.cn/', 'https://wx.10086.cn:444/']) assert.throws(() => __test__.assertWxUrl(url))
queue = Array.from({ length: 7 }, () => issuedCookies)
await assert.rejects(collect10086CookieByQqtTicket({ ticket: 'mock', phone }, { request, activate }), /跳转异常/)
queue = [home(), home()]
await assert.rejects(collect10086CookieByQqtTicket({ ticket: 'mock', phone }, { request, activate }), /未下发/)
const jar = new Map<string, string>(), expiries = new Map<string, number>()
__test__.collectWxCookies(response('', 200, { 'set-cookie': ['shareToken=value; Path=/; Max-Age=90'] }), jar, expiries, 1000)
assert.equal(expiries.get('shareToken'), 91000)
__test__.collectWxCookies(response('', 200, { 'set-cookie': ['shareToken=value; Path=/; Max-Age=0'] }), jar, expiries, 1000)
assert.equal(jar.has('shareToken'), false)

const now = new Date('2026-10-13T00:00:00Z')
const previous = { lastLoginMethod: 'yunpan' as const, lastLoginAt: '2026-10-12T00:00:00Z', cookieSource: 'sms' as const }
const meta = createSsoCookieMeta(previous, '2026-10-13T01:30:00Z', now)
assert.equal(meta.lastLoginMethod, 'yunpan')
assert.equal(meta.lastLoginAt, previous.lastLoginAt, 'CK renewal is not a new login')
assert.equal(meta.cookieSource, 'qqt_sso')
assert.equal(meta.cookieTtlSeconds, 5400, 'Expiry comes from WX, never a fabricated 72-hour window')
assert.throws(() => createSsoCookieMeta(previous, 'invalid', now))
assert.throws(() => createSsoCookieMeta(previous, '2026-10-12T00:00:00Z', now))
assert.equal(shouldRecover10086CookieByYunpan({ ...record, yunpanSession: undefined }), true)
assert.equal(shouldRecover10086CookieByYunpan({ ...record, disabledAt: 'now' }), false)

let saved = 0, exchanges = 0
const dependencies = {
  getAccountById: async () => record,
  issueAccountQqtTicket: async () => 'mock-ticket',
  collect10086CookieByQqtTicket: async () => { exchanges++; await new Promise(resolve => setTimeout(resolve, 10)); return collected },
  setAccountCookie: async (args: Parameters<typeof import('../services/accountsStore.js').setAccountCookie>[0]) => {
    saved++; assert.equal(args.ssoCookieExpireAt, collected.cookieExpireAt); return record
  },
  setAccountActivationInfo: async () => record,
}
const simultaneous = await Promise.all(Array.from({ length: 5 }, () => recover10086CookieByYunpan({ rec: record }, dependencies)))
assert.ok(simultaneous.every(result => result.ok))
assert.equal(exchanges, 1)
assert.equal(saved, 1)
saved = 0
const failed = await recover10086CookieByYunpan({ rec: record, clearOnYunpanFailure: true }, { ...dependencies,
  collect10086CookieByQqtTicket: async () => { throw new Error('mock upstream failure') } })
assert.equal(failed.ok, false)
assert.equal(saved, 0, 'Do not save an unverified CK or clear independently valid credentials')
assert.equal(record.yunpanSession?.authorization, 'mock-only-authorization')
assert.equal(record.qqtAccessToken, 'mock-global')
let reads = 0
const raced = await recover10086CookieByYunpan({ rec: record }, { ...dependencies,
  getAccountById: async () => ++reads === 1 ? record : { ...record, cookie: 'new-SMS-login' } })
assert.equal(raced.ok, false)
assert.equal(saved, 0, 'An exchange must not overwrite a newer interactive login')
reads = 0
const recoveredDuringRenewal = await recover10086CookieByYunpan({ rec: record }, { ...dependencies,
  getAccountById: async () => ++reads === 1 ? record : { ...record, cookie: 'verified-by-cloud-fallback',
    cookieSource: 'qqt_sso', cookieExpireAt: new Date(Date.now() + 1800000).toISOString() },
  collect10086CookieByQqtTicket: async () => { throw new Error('Must reuse WX cookie already verified during renewal') },
})
assert.equal(recoveredDuringRenewal.ok, true)
assert.equal(recoveredDuringRenewal.cookie, 'verified-by-cloud-fallback')
assert.equal(saved, 0)
console.log('qqt-sso-unit: ok; all upstream requests mocked')
