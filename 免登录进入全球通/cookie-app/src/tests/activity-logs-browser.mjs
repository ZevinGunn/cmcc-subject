import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const base = process.env.WORKSPACE_TEST_BASE || 'http://127.0.0.1:4193'
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):\d+$/)
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 860 }, serviceWorkers: 'block', reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    const errors = []
    let latest, outage = false, unavailable = false
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url()), path = url.pathname
      if (url.origin !== base) return route.abort()
      const ok = data => route.fulfill({ json: { ok: true, data } })
      if (path === '/api/access-logs/page-view') return ok({})
      if (req.method() === 'GET') {
        if (!path.startsWith('/api/')) return route.continue()
        if (path === '/api/admin/me') return ok({ admin: { username: '合成管理员' } })
        if (path === '/api/workspace/v1/activity-logs') {
          latest = Object.fromEntries(url.searchParams)
          assert.equal(req.headers()['x-workspace-client'], '1')
          if (outage) return route.fulfill({ status: 503, json: { ok: false } })
          const common = { slug: latest.slug, at: '2026-12-30T00:00:00.073Z', channel: 'activities',
            taskKind: '抢券请求', batch: '2026-12-30T07:59:57.000+08:00', sequence: 17, submitted: true }
          const records = [
            { ...common, phoneMasked: '199****0001', state: 'done', detail: '领券成功', durationMs: 0, code: '0', receivedAt: '2026-12-30T08:00:00.073+08:00' },
            { ...common, phoneMasked: '199****0002', state: 'failed', detail: '暂无库存', code: '160002', durationMs: 187 },
            { ...common, phoneMasked: '199****0001', state: 'unknown', detail: '连接异常，领取结果待核实', code: 'UPSTREAM_NETWORK' },
            { ...common, phoneMasked: '199****0003', state: 'skipped', taskKind: '预热', detail: '授权未通过', sequence: null, submitted: false },
            { ...common, at: '', phoneMasked: undefined, state: 'unknown', detail: '无逐次回执，结果待核实' },
          ].map((row, i) => ({ ...row, id: String(i) }))
          return ok({ records: latest.page === '1' ? records.filter(r => !latest.phone || r.phoneMasked?.endsWith(latest.phone)) : [],
            page: Number(latest.page), hasMore: latest.page === '1', unavailable: unavailable ? ['共享活动服务'] : [] })
        }
        if (path === '/api/workspace/activities-app/recharge/') return route.fulfill({ contentType: 'text/html', body: '<main>模拟活动</main>' })
      }
      errors.push(req.method() + ' ' + path)
      return route.abort()
    })
    await page.goto(base + '/v2/activities/recharge')
    await page.getByRole('navigation', { name: '活动管理' }).getByRole('link', { name: '执行日志' }).click()
    const log = page.getByRole('region', { name: '逐号执行日志' })
    const consoleView = log.getByRole('region', { name: '按时间倒序的逐号回执' })
    await consoleView.getByText(/领券成功/).waitFor()
    assert.equal(latest.slug, 'recharge')
    assert.equal(await consoleView.locator('li').count(), 5)
    assert.match(await consoleView.innerText(), /08:00:00\.073/)
    assert.match(await consoleView.innerText(), /第 17 次 · 已发起 · 响应码 0 · 0\s+ms/)
    assert.match(await consoleView.innerText(), /未提交/)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    assert.equal(await consoleView.evaluate(el => el.scrollWidth <= el.clientWidth), true)
    if (process.env.ACTIVITY_LOG_SHOTS) await page.screenshot({ path: process.env.ACTIVITY_LOG_SHOTS + '/' + width + '.png' })
    await log.getByRole('checkbox', { name: /只看本页/ }).check()
    assert.equal(await consoleView.locator('li').count(), 4)
    await log.getByText('重置').click()
    await consoleView.getByText('199****0001').first().click()
    await log.getByText(/本页 2 条/).waitFor()
    assert.equal(latest.phone, '0001')
    await log.getByLabel('按北京时间筛选日期').fill('2026-12-30')
    await consoleView.getByText(/领券成功/).waitFor()
    assert.equal(latest.day, '2026-12-30')
    await log.getByText('下一页').click()
    await log.getByText('暂无匹配的执行日志').waitFor()
    assert.equal(latest.page, '2')
    await log.getByLabel('搜索号码尾号').fill('0002')
    await log.getByLabel('搜索号码尾号').press('Enter')
    await consoleView.getByText(/暂无库存/).waitFor()
    assert.equal(latest.page, '1')
    assert.equal(latest.phone, '0002')
    outage = true
    await log.getByText('刷新日志').click()
    await page.locator('.ant-message').getByText(/读取失败，保留上次结果/).waitFor()
    await consoleView.getByText(/暂无库存/).waitFor()
    outage = false
    unavailable = true
    await log.getByText('刷新日志').click()
    await page.locator('.ant-message').getByText(/当前日志不完整/).waitFor()
    unavailable = false
    const select = log.getByLabel('选择活动日志')
    const slugs = await select.locator('option').evaluateAll(rows => rows.map(o => o.value))
    assert.ok(slugs.length >= 18)
    for (const slug of slugs) {
      await select.selectOption(slug)
      await consoleView.getByText(/领券成功/).waitFor()
      assert.equal(latest.slug, slug)
      assert.equal(latest.phone, undefined)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    }
    assert.deepEqual(errors, [])
    console.log(width, slugs.length, '项活动，逐号筛选、毫秒时间、逐次响应、部分失败与重试通过')
    await page.close()
  }
} finally { await browser.close() }
