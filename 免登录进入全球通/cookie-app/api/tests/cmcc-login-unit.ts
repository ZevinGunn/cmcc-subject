import assert from 'node:assert/strict'
import https from 'node:https'
import { EventEmitter } from 'node:events'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { httpsRequestText } from '../services/cmccHttp.js'
import { describeCmccLoginError } from '../services/cmccLoginError.js'

const originalRequest = https.request
const originalProxy = process.env.CMCC_HTTP_PROXY
const originalNow = Date.now
const originalConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error }
const logs: string[] = []
type Call = { proxy: boolean; body: string; method: string }
const calls: Call[] = []
let error: NodeJS.ErrnoException & { address?: string; port?: number }
let assignSocket = false
let statusCode = 200
let failDirect = false
let rejectProxy = true
let clock = originalNow()
Date.now = () => clock
for (const key of ['log', 'info', 'warn', 'error'] as const) {
  console[key] = (...args: unknown[]) => { logs.push(args.map(String).join(' ')) }
}

https.request = ((url: string, options: { agent: unknown; method: string; headers?: Record<string, string> }, callback: (response: unknown) => void) => {
  const call = { proxy: options.agent instanceof HttpsProxyAgent, body: '', method: options.method }
  calls.push(call)
  const request = Object.assign(new EventEmitter(), {
    getHeaders: () => options.headers || {},
    setTimeout() {},
    write(value: string) { call.body += value },
    end() {
      queueMicrotask(() => {
        if (assignSocket) request.emit('socket', {})
        if ((call.proxy && rejectProxy) || failDirect) {
          request.emit('error', error)
          return
        }
        request.emit('socket', {})
        const incoming = Object.assign(new EventEmitter(), { statusCode, headers: {} })
        callback(incoming)
        incoming.emit('data', Buffer.from('{"status":"0","message":"test-only"}'))
        incoming.emit('end')
      })
    },
  })
  return request
}) as unknown as typeof https.request

function setRefusal(port: number, address = '127.0.0.1') {
  error = Object.assign(new Error(`connect ECONNREFUSED ${address}:${port}`), { code: 'ECONNREFUSED', address, port })
}

const request = () => httpsRequestText({
  url: 'https://wx.10086.cn/website/bind/sendMsg',
  method: 'POST', body: 'telephone=synthetic-test-only',
})

try {
  process.env.CMCC_HTTP_PROXY = 'http://127.0.0.1:18081'
  setRefusal(18081)
  assert.equal((await request()).statusCode, 200)
  assert.deepEqual(calls.map(c => c.proxy), [true, false], 'Only a refused local proxy connection falls back to direct')
  assert.ok(calls.every(c => c.body === 'telephone=synthetic-test-only' && c.method === 'POST'))
  calls.length = 0
  await request()
  assert.deepEqual(calls.map(c => c.proxy), [false], 'A recently refused proxy must not delay every request')
  calls.length = 0
  clock += 31_000
  await request()
  assert.deepEqual(calls.map(c => c.proxy), [true, false], 'The proxy is checked again after the cooldown')
  calls.length = 0
  clock += 31_000
  rejectProxy = false
  await request()
  assert.deepEqual(calls.map(c => c.proxy), [true], 'A recovered proxy is used again without restarting')
  rejectProxy = true

  calls.length = 0
  process.env.CMCC_HTTP_PROXY = 'http://127.0.0.1:18082'
  setRefusal(18082)
  await request()
  assert.deepEqual(calls.map(c => c.proxy), [true, false], 'Proxy configuration changes take effect without restarting')

  for (const [proxy, address, port, code, connected] of [
    ['http://proxy.example:18083', '192.0.2.20', 18083, 'ECONNREFUSED', false],
    ['http://127.0.0.1:18084', '127.0.0.1', 18084, 'ETIMEDOUT', false],
    ['http://127.0.0.1:18085', '127.0.0.1', 18085, 'ECONNRESET', false],
    ['http://127.0.0.1:18086', '127.0.0.1', 18086, 'ECONNREFUSED', true],
    ['http://127.0.0.1:18087', '192.0.2.20', 443, 'ECONNREFUSED', false],
    ['http://127.0.0.1:18088', '127.0.0.1', 443, 'ECONNREFUSED', false],
  ] as const) {
    calls.length = 0
    process.env.CMCC_HTTP_PROXY = proxy
    setRefusal(port, address)
    error.code = code
    assignSocket = connected
    await assert.rejects(request, e => e === error)
    assert.equal(calls.length, 1, 'Remote proxy failures, timeouts, upstream failures, or an established tunnel must never replay a POST')
  }
  assignSocket = false

  for (const [proxy, address, port] of [
    ['http://localhost:18089', '::1', 18089],
    ['http://[::1]:18090', '::1', 18090],
  ] as const) {
    calls.length = 0
    process.env.CMCC_HTTP_PROXY = proxy
    setRefusal(port, address)
    await request()
    assert.deepEqual(calls.map(c => c.proxy), [true, false])
  }

  for (const directValue of ['direct', 'none', 'off', 'disabled']) {
    calls.length = 0
    process.env.CMCC_HTTP_PROXY = directValue
    rejectProxy = true
    statusCode = 200
    await request()
    assert.deepEqual(calls.map(c => c.proxy), [false], `${directValue} must disable proxy transport`)
  }

  calls.length = 0
  process.env.CMCC_HTTP_PROXY = 'http://127.0.0.1:18081'
  rejectProxy = false
  statusCode = 403
  assert.equal((await request()).statusCode, 403)
  assert.equal(calls.length, 1, 'An upstream HTTP rejection must not trigger a retry')
  calls.length = 0
  failDirect = true
  await assert.rejects(request, e => e === error)
  assert.equal(calls.length, 1, 'A direct connection failure must not retry')

  for (const [failure, expected] of [
    [Object.assign(new Error('private-address'), { code: 'ECONNREFUSED' }), 'UPSTREAM_CONNECTION_FAILED'],
    [Object.assign(new Error('private-host'), { code: 'ENOTFOUND' }), 'UPSTREAM_DNS_ERROR'],
    [new Error('UPSTREAM_TIMEOUT'), 'UPSTREAM_TIMEOUT'],
    [Object.assign(new Error('private-cert'), { code: 'CERT_HAS_EXPIRED' }), 'UPSTREAM_TLS_ERROR'],
    [new Error('Failed to fetch login HTML: 403'), 'LOGIN_PAGE_HTTP_403'],
    [new Error('Failed to extract csrf/reqTmp from login HTML'), 'LOGIN_PAGE_INVALID'],
    [new Error('Failed to fetch risk token: 503'), 'LOGIN_RISK_TOKEN_FAILED'],
    [new Error('Failed to parse risk token'), 'LOGIN_RISK_TOKEN_FAILED'],
    [Object.assign(new Error('/private/crypto.js'), { code: 'ENOENT' }), 'LOGIN_CRYPTO_UNAVAILABLE'],
    [new Error('cookie=secret; token=secret'), 'UPSTREAM_ERROR'],
    [null, 'UPSTREAM_ERROR'],
  ] as const) {
    const described = describeCmccLoginError(failure)
    assert.equal(described.errorCode, expected)
    assert.equal(/private|secret|cookie=|token=/.test(described.message), false)
    assert.ok(described.httpStatus >= 500)
  }
  assert.equal(logs.some(line => line.includes('临时直连')), true)
} finally {
  https.request = originalRequest
  Date.now = originalNow
  Object.assign(console, originalConsole)
  if (originalProxy === undefined) delete process.env.CMCC_HTTP_PROXY
  else process.env.CMCC_HTTP_PROXY = originalProxy
}
console.log('cmcc-login-unit: OK (offline only)')
