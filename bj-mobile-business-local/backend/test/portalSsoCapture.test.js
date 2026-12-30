import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { capturePortalSso, pagePath } from '../src/services/portalSsoCapture.js'

const origin = 'https://service.bj.10086.cn'
const url = `${origin}/nwt/sso/touchLogin?XEbtxIBt=secret`

test('retains HTTP metadata when navigation discards the response body', async () => {
  const page = new EventEmitter()
  const capture = await capturePortalSso({}, page, origin)
  page.emit('response', {
    url: () => url,
    status: () => 400,
    headers: () => ({ 'content-type': 'text/html', location: '/login?artifact=secret&backUrl=private' }),
    text: async () => { throw new Error('No resource with given identifier found') },
  })
  const result = await capture.wait(100)
  assert.equal(result.status, 400)
  assert.equal(result.contentType, 'text/html')
  assert.equal(result.response, null)
  assert.match(result.bodyReadError, /No resource/)
  assert.equal(result.location, `${origin}/login`)
  await capture.dispose()
  assert.equal(page.listenerCount('response'), 0)
})

test('waits for an SSO response arriving after the initial page load', async () => {
  const page = new EventEmitter()
  const capture = await capturePortalSso({}, page, origin)
  const pending = capture.wait(500)
  const timer = setTimeout(() => page.emit('response', {
    url: () => url, status: () => 200,
    text: async () => JSON.stringify({ access_token: 'test-access' }),
  }), 20)
  const result = await pending
  clearTimeout(timer)
  assert.equal(result.response.access_token, 'test-access')
  await capture.dispose()
})

test('distinguishes network failure from an HTTP response and handles timeout', async () => {
  const page = new EventEmitter()
  const capture = await capturePortalSso({}, page, origin)
  assert.equal(await capture.wait(5), null)
  page.emit('requestfailed', { url: () => url, method: () => 'POST', failure: () => ({ errorText: 'net::ERR_CONNECTION_RESET' }) })
  const result = await capture.wait(100)
  assert.equal(result.status, 0)
  assert.equal(result.requestFailed, 'net::ERR_CONNECTION_RESET')
  assert.equal(capture.failures[0].path, '/nwt/sso/touchLogin')
  await capture.dispose()
})

test('captures the exact blank response before resuming a browser redirect', async () => {
  const page = new EventEmitter()
  const cdp = new EventEmitter()
  const commands = []
  cdp.send = async (command) => {
    commands.push(command)
    if (command === 'Fetch.getResponseBody') return { body: Buffer.from(' \r\n   ').toString('base64'), base64Encoded: true }
  }
  cdp.detach = async () => commands.push('detach')
  const capture = await capturePortalSso({ newCDPSession: async () => cdp }, page, origin)
  cdp.emit('Fetch.requestPaused', { requestId: 'test', responseStatusCode: 400, responseHeaders: [{ name: 'Content-Type', value: 'text/html' }] })
  // Playwright's later event must not replace the body already read via CDP.
  page.emit('response', { url: () => url, text: async () => { throw new Error('body gone') } })
  const result = await capture.wait(100)
  assert.equal(result.status, 400)
  assert.equal(result.response, ' \r\n   ')
  assert.equal(result.bodyLength, 6)
  assert.equal(result.bodyEmpty, true)
  assert.deepEqual(commands, ['Fetch.enable', 'Fetch.getResponseBody', 'Fetch.continueRequest'])
  assert.equal(capture.responses.length, 1)
  await capture.dispose()
  assert.deepEqual(commands.slice(-2), ['Fetch.disable', 'detach'])
})

test('resumes the browser even if CDP body retrieval fails', async () => {
  const page = new EventEmitter()
  const cdp = new EventEmitter()
  const commands = []
  cdp.send = async (command) => {
    commands.push(command)
    if (command === 'Fetch.getResponseBody') throw new Error('body unavailable')
  }
  cdp.detach = async () => {}
  const capture = await capturePortalSso({ newCDPSession: async () => cdp }, page, origin)
  cdp.emit('Fetch.requestPaused', { requestId: 'test', responseStatusCode: 302 })
  const result = await capture.wait(100)
  assert.equal(result.status, 302)
  assert.equal(result.bodyReadError, 'body unavailable')
  assert.ok(commands.includes('Fetch.continueRequest'))
  await capture.dispose()
})

test('falls back to Playwright capture if CDP is unavailable', async () => {
  const page = new EventEmitter()
  const capture = await capturePortalSso({ newCDPSession: async () => { throw new Error('CDP unavailable') } }, page, origin)
  page.emit('response', { url: () => url, status: () => 200, text: async () => '{"message":"上游原文"}' })
  const result = await capture.wait(100)
  assert.equal(result.response.message, '上游原文')
  assert.equal(capture.captureError, 'CDP unavailable')
  assert.equal(pagePath(`${origin}/check?artifact=x&backUrl=https://example.com?phone=123`), `${origin}/check`)
  await capture.dispose()
})
