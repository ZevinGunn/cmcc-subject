import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { chromium } from 'playwright'
import { ACTIVITY_ENTRIES, activityHref, activityPanelHref, moduleForPath, usesModule } from '../v2/lib/activityNavigation.ts'

const base = process.env.WORKSPACE_TEST_BASE || 'http://127.0.0.1:4187'
const fixture = process.env.ACTIVITIES_FIXTURE_BASE || 'http://127.0.0.1:4190'
for (const origin of [base, fixture]) assert.match(origin, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/)
assert.notEqual(base, fixture, '活动接口须使用独立的合成服务')
const prefix = '/api/workspace/activities-app', output = '/tmp/cmcc-panel-activities'
await fs.mkdir(output, { recursive: true })
assert.equal(activityPanelHref('/recharge/?tab=tasks&panel=1'), '/v2/activities/recharge?tab=tasks')
assert.equal(activityPanelHref('/lingxi/tasks'), '/v2/workspace/lingxi/tasks')
assert.equal(activityPanelHref('/'), '/v2/benefits')
assert.equal(activityPanelHref('/checkin?panel=1'), '/v2/activities/checkin')
assert.equal(activityPanelHref('/checkin/wechat?panel=1&authorize=1'), '/v2/activities/wechat-checkin?authorize=1')
assert.equal(activityPanelHref('/accounts'), '/v2/modules/accounts')
assert.equal(activityPanelHref('/login?account=abc'), '/v2/modules/accounts?account=abc')
const plans = ['checkin', 'star-day', 'net-age', 'seven-day'].map(slug => ({
  id: 'fixture-' + slug, slug, channel: 'activities', enabled: false, title: '保留计划', time: '08:00',
}))
const candidates = {
  'daily-gold': '#gold-accounts', 'monthly-coupon': '#monthly-accounts',
  'mobile-rights': '#rights-accounts', coupons: '#coupons-accounts',
}
for (const path of ['https://example.com/', '//example.com/', '/api/logins', '/recharge/unrecognized']) assert.equal(activityPanelHref(path), undefined)
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const failures = [], visited = []
let isClosing = false
try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 960 }, reducedMotion: 'reduce', serviceWorkers: 'block' })
    page.setDefaultTimeout(10000)
    let isPageClosing = false
    page.on('pageerror', error => failures.push(`${width}: ${error.message}`))
    await page.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url())
      if (url.origin !== base) { failures.push(`外部请求：${url.origin}`); return route.abort() }
      if (url.pathname.startsWith(prefix + '/')) {
        if (url.pathname.endsWith('/integration/accounts')) failures.push('访问活动不应触发手动接入账号')
        try {
          const response = await route.fetch({ url: fixture + url.pathname + url.search, maxRedirects: 0 })
          return await route.fulfill({ response })
        } catch (error) {
          if (!isClosing && !isPageClosing) {
            failures.push(error.message)
            return route.abort()
          }
          return
        }
      }
      if (!url.pathname.startsWith('/api/')) return route.continue()
      if (url.pathname.startsWith('/api/workspace/v1/')) {
        const payload = url.pathname.endsWith('/status') ? { enabled: true, available: true, canManageCommands: true, capabilities: ['mobile_har'] }
          : url.pathname.endsWith('/activity-ledger') ? { plans, records: [], unavailable: [], page: 1 }
          : { accounts: [], conversations: [], tasks: [] }
        return route.fulfill({ json: { ok: true, data: payload } })
      }
      if (url.pathname === '/api/admin/me') return route.fulfill({ json: { ok: true, data: { admin: { username: '合成管理员' } } } })
      if (url.pathname === '/api/access-logs/page-view') return route.fulfill({ json: { ok: true, data: {} } })
      failures.push(`未模拟接口：${request.method()} ${url.pathname}`)
      return route.abort()
    })
    const noOverflow = async () => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}: 主面板横向溢出`)
      assert.ok(await page.locator('iframe').evaluate(node => node.contentDocument.documentElement.scrollWidth <= node.clientWidth + 1), `${width}: 活动页横向溢出`)
    }
    // 只访问活动宿主的当前入口和经过台账校验的原有计划。
    for (const entry of ACTIVITY_ENTRIES) {
      const item = moduleForPath(activityHref(entry.slug))
      const reference = item && usesModule(item[0]) ? plans.find(plan => plan.slug === entry.slug) : null
      if (item && usesModule(item[0]) && !reference) continue
      const view = reference ? '?planRef=' + reference.id : ''
      await page.goto(base + activityHref(entry.slug) + view)
      const frame = page.frameLocator('iframe.panel-activity-frame')
      await frame.locator('html[data-cookie-panel=true]').waitFor()
      await frame.locator('#workspace-navigation').waitFor({ state: 'attached' })
      await page.getByRole('status').filter({ hasText: '正在加载活动页面' }).waitFor({ state: 'hidden' })
      const frameUrl = new URL(await page.locator('iframe.panel-activity-frame').getAttribute('src'), base)
      assert.equal(frameUrl.pathname, prefix + entry.path)
      assert.equal(frameUrl.searchParams.get('panel'), '1')
      assert.equal(frameUrl.searchParams.has('view'), false)
      assert.equal(frameUrl.searchParams.has('planRef'), false)
      if (view) assert.equal(new URL(page.url()).search, view)
      assert.equal(await page.locator('.panel-topbar h1:visible').count(), 1)
      assert.equal(await frame.locator('h1:visible').count(), 0, entry.label + ' 无重复主标题')
      assert.equal(await frame.locator('.workspace-nav:visible, .workspace-topbar:visible, .activity-workspace-back').count(), 0, entry.label)
      // 合成服务禁止连接运营商，卡券页自动查询会产生一个经宿主转发的认证提示。
      const expected = entry.slug === 'coupons' ? ['APP 卡券认证失败，请校验共享账号后重试。'] : []
      if (expected.length) await page.locator('.ant-message').getByRole('alert').filter({ hasText: expected[0] }).waitFor()
      assert.deepEqual(await page.getByRole('alert').allTextContents(), expected, entry.label)
      await noOverflow()
      const nav = page.getByRole('navigation', { name: '活动管理' })
      assert.equal(await nav.getByRole('link', { name: '账号中心' }).getAttribute('href'), '/v2/modules/accounts')
      assert.equal(await nav.getByRole('combobox').count(), 0)
      if (reference) await nav.getByText(/原有计划/).waitFor()
      if (candidates[entry.slug]) {
        const rows = frame.locator(candidates[entry.slug])
        for (const mask of ['199****4812', '199****3800']) await rows.getByText(mask, { exact: true }).first().waitFor({ state: 'attached' })
        await noOverflow()
      }
      if (entry.slug === 'monthly-coupon') {
        const candidate = frame.locator('#monthly-accounts tr').filter({ hasText: '199****3800' }).getByRole('checkbox')
        assert.equal(await candidate.isChecked(), false)
        await candidate.check()
        await frame.getByRole('button', { name: '设置所选账号', exact: true }).click()
        await frame.locator('#monthly-settings-description').getByText(/仅更新所选 1 个账号/).waitFor()
        assert.equal(await frame.locator('#monthly-auto-enabled').isChecked(), false)
        assert.equal(await frame.locator('#monthly-retry-interval').isDisabled(), true)
        await page.keyboard.press('Escape')
        await candidate.uncheck()
      }
      if (entry.slug === 'recharge') {
        await frame.locator('#wed-status-rows').getByText('199****4812', { exact: true }).first().waitFor()
        assert.equal(await frame.locator('#wed-status-rows').getByText('199****3800', { exact: true }).count(), 0)
        await frame.locator('#wed-tab-plans').click()
        await frame.locator('#wed-plan-new').click()
        const candidate = frame.locator('#wed-plan-accounts label').filter({ hasText: '199****3800' }).locator('input')
        assert.equal(await candidate.isChecked(), false)
        await frame.locator('#wed-plan-all').click()
        assert.equal(await candidate.isChecked(), true)
        await frame.locator('#wed-plan-close').click()
        await frame.locator('#wed-tab-tasks').click()
        await page.waitForURL(base + '/v2/activities/recharge?tab=tasks')
        await frame.locator('#wed-tasks:visible').waitFor()
        for (let attempt = 0; attempt < 2; attempt++) {
          const loaded = page.waitForResponse(response => response.request().resourceType() === 'document' && response.url().includes(prefix + '/recharge/'))
          await page.getByRole('button', { name: '刷新面板', exact: true }).click()
          await loaded
          await frame.locator('#wed-tasks:visible').waitFor()
        }
        await page.reload()
        await frame.locator('html[data-cookie-panel=true]').waitFor()
        await frame.locator('#wed-tasks:visible').waitFor()
        // A same-origin message from the parent is not a message from the active frame.
        await page.evaluate(() => window.postMessage({ type: 'cmcc-activity-navigate', path: '/accounts' }, location.origin))
        assert.equal(new URL(page.url()).pathname, '/v2/activities/recharge')
      }
      await page.screenshot({ path: `${output}/${width}-${entry.slug}.png`, fullPage: true })
      visited.push({ width, page: entry.slug })
    }
    await page.getByRole('button',{name:'搜索能力',exact:true}).filter({visible:true}).click()
    const navigation = page.getByRole('dialog', { name: '搜索能力' })
    await navigation.getByLabel('搜索页面或活动').fill('充值日')
    await navigation.getByRole('link', { name: '周三充值日 · 话费券', exact: true }).click()
    await page.waitForURL(base + '/v2/activities/recharge')
    await page.frameLocator('.panel-frame-ready iframe.panel-activity-frame').locator('#wed-tab-tasks').waitFor()
    if (width < 992) await page.locator('.ant-drawer-mask:visible').waitFor({ state: 'hidden' })
    await noOverflow()
    await page.goto(base + activityHref('checkin') + '?planRef=not-owned')
    await page.getByRole('alert').getByText('此计划已变更或不可用').waitFor()
    assert.equal(await page.locator('iframe.panel-activity-frame').count(), 0)
    isPageClosing = true
    await page.close()
  }
  assert.deepEqual(failures, [])
  console.log(`已验证 ${visited.length} 个桌面/移动活动页面，以及统一菜单、跨页跳转、标签刷新和消息来源校验。截图：${output}`)
} finally { isClosing = true; await browser.close() }
