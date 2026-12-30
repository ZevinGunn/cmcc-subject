import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { chromium } from 'playwright'

const base = 'http://127.0.0.1:4190'
const prefix = '/api/workspace/activities-app'
const output = '/tmp/workspace-activities-ui'
await fs.mkdir(output, { recursive: true })
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const paths = ['/checkin', '/checkin/wechat', '/star-day', '/recharge/', '/monthly-coupon', '/net-age', '/seven-day', '/daily-gold', '/mobile-rights', '/member-benefits', '/coupons', '/information', '/platforms']
const errors = []
try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: 'reduce' })
    page.on('pageerror', error => errors.push(error.message))
    page.on('response', response => {
      if (response.request().resourceType() === 'script' && response.status() !== 200) errors.push(`脚本不可用：${new URL(response.url()).pathname}`)
      const path = new URL(response.url()).pathname.replace(prefix, '').replace(/^\/public\/[a-f0-9]{12}/, '')
      if (/^\/(?:recharge\/)?api\//.test(path) && !response.headers()['content-type']?.includes('application/json')) errors.push(`接口未返回 JSON：${path}`)
    })
    await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
    for (const path of paths) {
      const response = await page.goto(base + prefix + path)
      assert.equal(response.status(), 200, path)
      await page.getByRole('link', { name: '返回移动工作台', exact: true }).waitFor()
      assert.equal(await page.getByRole('link', { name: '返回移动工作台', exact: true }).getAttribute('href'), '/v2/workspace/activities')
      await page.waitForLoadState('load')
      await page.locator('#workspace-navigation').waitFor({ state: 'attached' })
      if (path === '/recharge/') await page.locator('#wed-status-rows').getByText('199****4812', { exact: true }).first().waitFor()
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width} ${path} 横向溢出`)
      await page.screenshot({ path: `${output}/${width}-${path.replaceAll('/', '') || 'home'}.png`, fullPage: true })
    }
    await page.goto(base + prefix + '/public/9da856cb57ff/seven-day')
    assert.equal(await page.getByRole('link', { name: '返回移动工作台', exact: true }).getAttribute('href'), '/v2/workspace/activities?publicLinkId=9da856cb57ff')
    await page.close()
  }
  assert.deepEqual(errors, [])
  console.log(`已验证 ${paths.length} 个上游页面的桌面、移动布局及公开页返回路径。截图：${output}`)
} finally { await browser.close() }
