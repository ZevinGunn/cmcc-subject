import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const base = process.env.WORKSPACE_TEST_BASE || 'http://127.0.0.1:4175'
assert.match(base, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/)
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const endpoint = '/api/workspace/v1/number-pool'
try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 850 }, reducedMotion: 'reduce', serviceWorkers: 'block' })
    page.setDefaultTimeout(5000)
    const errors = [], attempts = []
    page.on('pageerror', error => errors.push(error.message))
    const numbers = ['a', 'b'].map((ch, index) => ({
      id: ch.repeat(32), phoneMasked: '138****0000', health: 'valid', lingxi: 'valid',
      sources: [{ id: ch, kind: index ? 'sms' : 'module' }],
      removalVersion: index ? undefined : 'd'.repeat(32),
    }))
    const [target] = numbers
    let release
    const pending = new Promise(resolve => { release = resolve })
    await page.route('**/*', async route => {
      const req = route.request()
      const url = new URL(req.url())
      const path = url.pathname
      if (url.origin !== base) { errors.push(path); return route.abort() }
      if (req.method() === 'DELETE') {
        attempts.push({ path, body: req.postDataJSON(), client: req.headers()['x-workspace-client'] })
        if (attempts.length === 1) return route.fulfill({ status: 409, json: {
          ok: false, message: '账号正在使用，稍后重试。', errorCode: 'BUSY',
        } })
        await pending
        numbers.shift()
        return route.fulfill({ json: { ok: true, data: { removed: true, id: target.id } } })
      }
      if (req.method() !== 'GET' && path !== '/api/access-logs/page-view') { errors.push(path); return route.abort() }
      if (!path.startsWith('/api/')) return route.continue()
      if (path === '/api/modules/cmcc-1/api/accounts') return route.fulfill({ json: { accounts: [] } })
      if (path.startsWith('/api/modules/')) return route.fulfill({ json: { available: 1, total: 2, activities: {} } })
      const data = {
        [endpoint]: { numbers }, '/api/admin/me': { admin: { username: '管理员' } },
        '/api/workspace/v1/status': { enabled: true, available: true, canManageCommands: true, capabilities: ['mobile_har'] },
        '/api/workspace/v1/accounts': { accounts: [] }, '/api/accounts': { accounts: [] }, '/api/access-logs/page-view': {},
      }[path]
      if (!data) { errors.push(path); return route.abort() }
      return route.fulfill({ json: { ok: true, data } })
    })
    await page.goto(base + '/v2/modules/accounts')
    const pool = page.getByRole('region', { name: '号码状态与活动' })
    const remove = pool.getByRole('button', { name: '删除账号 ' + target.phoneMasked })
    await remove.waitFor()
    assert.equal(await remove.count(), 1)
    assert.equal(await pool.getByRole('article').count(), 2)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    const dialog = page.getByRole('dialog')
    const confirm = dialog.getByRole('button', { name: '确认删除' })
    await remove.click()
    await dialog.getByText(/138\*{4}0000/).waitFor()
    await dialog.getByRole('button', { name: /取\s*消/ }).click()
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(attempts.length, 0)
    await remove.click()
    await confirm.click()
    await pool.getByRole('alert').filter({ hasText: '账号正在使用' }).waitFor()
    assert.equal(await pool.getByRole('article').count(), 2)
    await dialog.waitFor({ state: 'hidden' })
    await remove.click()
    const submitted = page.waitForRequest(request => request.method() === 'DELETE')
    await confirm.evaluate(button => { button.click(); button.click() })
    await submitted
    await dialog.getByRole('button', { name: /取\s*消/, disabled: true }).waitFor()
    assert.equal(attempts.length, 2)
    assert.deepEqual(attempts[1], { path: endpoint + '/' + target.id, body: { version: target.removalVersion }, client: '1' })
    release()
    await pool.getByRole('status').filter({ hasText: '已从账号中心删除' }).waitFor()
    await remove.waitFor({ state: 'detached' })
    assert.equal(await pool.getByRole('article').count(), 1)
    assert.equal(await pool.getByText('App 验证码').count(), 1)
    assert.equal(attempts.length, 2)
    assert.deepEqual(errors, [])
    await page.close()
    console.log(width, '账号中心同掩码账号删除、取消、繁忙、重复点击、刷新均通过')
  }
} finally { await browser.close() }
