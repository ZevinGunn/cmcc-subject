import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import net from 'node:net'
import { chromium } from 'playwright'

// Use a dedicated, ordinary Chrome session with its supported debugging API.
// Keep the official scripts, browser identity and security checks intact.
export async function launchStandardChrome(executablePath, { timeoutMs = 15000 } = {}) {
  const profile = await mkdtemp(join(tmpdir(), 'bmcc-portal-chrome-'))
  let child
  let browser
  let exited
  let launchError
  let closed = false
  const cleanup = async () => {
    if (closed) return
    closed = true
    if (browser?.isConnected()) {
      try {
        const cdp = await browser.newBrowserCDPSession()
        await cdp.send('Browser.close')
      } catch { /* The process may already have closed. */ }
      await browser.close().catch(() => null)
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      await Promise.race([exited, delay(1500)])
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM')
        await Promise.race([exited, delay(1500)])
      }
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => null)
  }

  try {
    const server = net.createServer()
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const port = server.address().port
    await new Promise((resolve) => server.close(resolve))
    child = spawn(executablePath, [
      `--remote-debugging-port=${port}`,
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ], { stdio: 'ignore' })
    exited = new Promise((resolve) => {
      child.once('exit', resolve)
      child.once('error', (error) => { launchError = error; resolve() })
    })
    const endpoint = `http://127.0.0.1:${port}`
    const deadline = Date.now() + timeoutMs
    let ready = false
    while (Date.now() < deadline) {
      if (launchError) throw launchError
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('独立 Chrome 已退出')
      try {
        const response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(500) })
        if (response.ok) { ready = true; break }
      } catch { /* Wait for Chrome's local debugger to start. */ }
      await delay(100)
    }
    if (!ready) throw new Error('等待独立 Chrome 调试接口超时')
    browser = await chromium.connectOverCDP(endpoint, { timeout: timeoutMs })
    const context = browser.contexts()[0]
    if (!context) throw new Error('独立 Chrome 未提供浏览器会话')
    return {
      transport: 'standard-chrome-cdp',
      isConnected: () => browser.isConnected(),
      async newContext({ extraHTTPHeaders = {} } = {}) {
        // Chrome supplies its actual User-Agent and matching client hints.
        const headers = Object.fromEntries(Object.entries(extraHTTPHeaders).filter(([key]) => key.toLowerCase() !== 'user-agent'))
        await context.setExtraHTTPHeaders(headers)
        return context
      },
      close: cleanup,
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }
