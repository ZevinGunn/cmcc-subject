import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { launchStandardChrome } from '../src/services/standardChrome.js'

test('standard Chrome uses its own browser identity and closes its dedicated session', async (t) => {
  let receivedAgent
  const server = http.createServer((req, res) => {
    receivedAgent = req.headers['user-agent']
    res.end('<title>Local login transport check</title>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const browser = await launchStandardChrome(process.env.PLAYWRIGHT_CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
  t.after(() => browser.close())
  const context = await browser.newContext({ userAgent: 'fake-agent', extraHTTPHeaders: { 'User-Agent': 'fake-agent', 'Accept-Language': 'zh-CN' } })
  const page = await context.newPage()
  await page.goto(`http://127.0.0.1:${server.address().port}`)
  assert.equal(await page.title(), 'Local login transport check')
  assert.match(receivedAgent, /Chrome\//)
  assert.notEqual(receivedAgent, 'fake-agent')
  assert.equal(receivedAgent, await page.evaluate(() => navigator.userAgent))
  await browser.close()
  assert.equal(browser.isConnected(), false)
  await browser.close()
})

test('a missing standard Chrome executable fails without pretending the browser started', async () => {
  await assert.rejects(() => launchStandardChrome('/nonexistent-bmcc-test/chrome', { timeoutMs: 500 }), /ENOENT/)
})
