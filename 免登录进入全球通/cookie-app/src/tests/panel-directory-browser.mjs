import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { chromium } from 'playwright'
import {
  ACCOUNT_CENTER, ACTIVITIES, ACTIVITY_CATALOG, ACTIVITY_TOOLS, PANEL_ENTRIES, PANEL_GROUPS,
  panelEntryForPath, findPanelEntries,
} from '../v2/lib/panelNavigation.ts'
import { ACTIVITY_ENTRIES, activityHref, legacyModuleHref } from '../v2/lib/activityNavigation.ts'

const base = process.env.WORKSPACE_TEST_BASE || 'http://127.0.0.1:4187'
assert.match(base, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/)
const folder = '/tmp/cmcc-panel-directory'
await fs.mkdir(folder, { recursive: true })
const routes = new Set(PANEL_ENTRIES.map(item => item.href))
assert.equal(routes.size, PANEL_ENTRIES.length)
const primary = PANEL_GROUPS.flatMap(group => group.items.map(item => item.href))
assert.equal(primary.length, 16)
for (const page of ['/v2/calendar', '/v2/notifications', '/v2/health']) assert.ok(primary.includes(page))
for (const entry of PANEL_ENTRIES) {
  const url = new URL(entry.href, base)
  assert.equal(panelEntryForPath(url.pathname, url.search).href, entry.href)
}
for (const activity of ACTIVITY_ENTRIES) assert.ok(routes.has(activityHref(activity.slug)))
assert.equal(routes.has('/v2/activities/overview'), false)
assert.equal([...routes].some(href => href.startsWith('/v2/modules/cmcc-1')), false)
assert.equal(panelEntryForPath('/v2/activities/overview').href, '/v2/benefits')
for (const [search, hash, expected] of [
  ['', '', '/v2/benefits'],
  ['?activity=native-group', '', '/v2/activities/native-group'],
  ['?activity=wechat-checkin', '#authorize', '/v2/activities/wechat-checkin?authorize=1#authorize'],
  ['?activity=checkin', '', '/v2/activities/checkin'],
  ['?activity=recharge&tab=tasks', '', '/v2/activities/recharge?tab=tasks'],
  ['?activity=lingxi-welfare', '', '/v2/modules/lingxi-welfare'],
  ['?activity=accounts&number=number-0', '', '/v2/modules/accounts?number=number-0'],
]) {
  assert.equal(legacyModuleHref(search, hash), expected)
  assert.equal(panelEntryForPath('/v2/modules/cmcc-1', search).href, expected.split('?')[0])
}
assert.equal(findPanelEntries('号码池')[0].href, ACCOUNT_CENTER)
assert.equal(findPanelEntries('har')[0].href, ACCOUNT_CENTER)
assert.equal(findPanelEntries('周三充值日').length, 1)
assert.equal(findPanelEntries('拼图').length, 0)

const catalog = ACTIVITY_CATALOG.flatMap(group => group.items)
const overview = { href: ACTIVITIES, label: '活动概览' }
const directory = [overview, ...catalog, ...ACTIVITY_TOOLS]
assert.equal(catalog.length, 15)
assert.equal(ACTIVITY_TOOLS.length, 2)
assert.equal(new Set(directory.map(item => item.href)).size, 18)
for (const item of directory) assert.ok(routes.has(item.href))

const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const errors = []
try {
  for (const width of [1440, 1024, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: 'reduce', serviceWorkers: 'block' })
    page.setDefaultTimeout(7000)
    page.on('pageerror', error => errors.push(error.message))
    let fail = true
    const numbers = ['valid','login_required','unconfirmed'].map((health,i) => ({
      id: 'number-' + i, phoneMasked: '138****000' + i, health, lingxi: 'valid', welfare: health, recharge: 'unconfirmed', rechargeSession: 'pending',
      welfareSelected: i === 0, sources: [{ id: 'source-' + i, kind: 'sms', health, checkedAt: '2026-12-10T00:00:00Z' }],
    }))
    await page.route('**/*', async route => {
      const req = route.request()
      const url = new URL(req.url())
      const path = url.pathname
      if (url.origin !== base || (req.method() !== 'GET' && path !== '/api/access-logs/page-view')) {
        errors.push(path)
        return route.abort()
      }
      if (!path.startsWith('/api/')) return route.continue()
      if (req.resourceType() === 'document' && (path.startsWith('/api/modules/cmcc-1/') || path.startsWith('/api/workspace/activities-app/'))) {
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html><body data-workspace="fixture"><p>本地活动页面</p></body>' })
      }
      if (path === '/api/modules/cmcc-1/api/accounts') return route.fulfill({ json: { accounts: [] } })
      if (path === '/api/modules/cmcc-1/api/activity-account-counts') return route.fulfill({ json: { available: 2, total: 3 } })
      if (path === '/api/modules/cmcc-1/api/checkin/summary') return route.fulfill({ json: {
        day: '2026-12-10', server_time: '2026-12-10T11:11:11+08:00', accounts: [],
      } })
      if (path === '/api/workspace/activities-app/integration/status') return route.fulfill({ json: { accounts: [], revision: 'fixture', background: false } })
      if (path === '/api/workspace/activities-app/integration/logs') return route.fulfill({ json: { logs: [] } })
      if (path === '/api/modules/cmcc-1/api/panel-agenda') return route.fulfill({ json: { plans: [], missing: [] } })
      if (path === '/api/workspace/activities-app/recharge/api/plans') return route.fulfill({ json: { plans: [], configured: false } })
      if (path === '/api/workspace/v1/lingxi/campaign' && url.searchParams.get('view') === 'summary') {
        return route.fulfill({ json: { ok: true, data: { plans: [] } } })
      }
      if (path === '/api/modules/cmcc-1/api/activity-availability') return route.fulfill({ json: {
        available: 2, total: 3, activities: { 'wechat-checkin': { wechatLogin: 1, confirmed: 1 } },
      } })
      if (path === '/api/workspace/activities-app/integration/number-activities') {
        return route.fulfill({ json: { actions: [{ accountId: 'source-0', slug: 'checkin', at: 1795446600, httpStatus: 200 }] } })
      }
      if (path === '/api/workspace/v1/number-pool' && fail) return route.fulfill({ status: 503, json: { ok: false } })
      const data = {
        '/api/admin/activity-egress': { checkedAt: new Date().toISOString(), connections: [] },
        '/api/workspace/v1/activity-ledger': { plans: [], records: [], unavailable: [], truncated: false, page: 1, hasMore: false },
        '/api/workspace/v1/number-pool': { numbers }, '/api/admin/me': { admin: { username: '测试管理员' } },
        '/api/workspace/v1/status': { enabled: true, available: true, canManageCommands: true, capabilities: ['mobile_har'] },
        '/api/workspace/v1/cloud-drive': { revision: 'fixture', accounts: [], activities: [] },
        '/api/workspace/v1/accounts': { accounts: [] },
        '/api/lucky-three-day/accounts': { accounts: [] },
        '/api/accounts': { accounts: [] }, '/api/access-logs/page-view': {},
      }[path]
      if (!data) { errors.push(path); return route.abort() }
      return route.fulfill({ json: { ok: true, data } })
    })
    const overflow = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.goto(base + ACCOUNT_CENTER)
    const pool = page.getByRole('region', { name: '号码状态与活动' })
    await page.locator('.ant-message').getByText(/无法读取最新检测结果/).waitFor()
    fail = false
    await pool.getByRole('button', { name: '重试' }).click()
    await pool.getByText(numbers[0].phoneMasked).waitFor()
    assert.equal(await pool.getByRole('article').count(), 3)
    await pool.getByRole('button', { name: /^有效/ }).click()
    assert.equal(await pool.getByRole('article').count(), 1)
    await pool.getByRole('button', { name: /来源与记录/ }).click()
    await pool.getByText(/签到有礼 · 有请求记录/).waitFor()
    assert.equal(await pool.getByRole('button', { name: '导入 HAR 抓包' }).count(), 1)
    assert.equal(await page.locator('iframe[title="账号中心"]').count(), 0)
    fail = true
    await pool.getByRole('button', { name: '刷新列表' }).click()
    await page.locator('.ant-message').getByText(/已保留上次读取/).waitFor()
    assert.equal(await pool.getByRole('article').count(), 1)
    fail = false
    const manager = page.getByRole('link', { name: '业务账号', exact: true })
    assert.equal(await manager.getAttribute('href'), '/v2/accounts')
    await page.getByRole('link',{name:'号码与授权',exact:true}).waitFor()
    assert.equal(await page.getByRole('link',{name:'共享目录',exact:true}).count(), 0)
    assert.equal(await page.getByRole('link',{name:'登录与导入',exact:true}).count(), 0)
    await overflow()
    await page.screenshot({ path: folder + '/' + width + '-directory.png', fullPage:true })
    await manager.click()
    await page.waitForURL(base + '/v2/accounts')
    await page.getByText('业务账号管理', {exact:true}).waitFor()
    assert.equal(await manager.getAttribute('aria-current'), 'page')
    await overflow()
    await page.goto(base + ACTIVITIES)
    const mobile = width < 992
    const sidebar = page.getByRole('navigation', { name: 'V2 管理导航' }).filter({ visible: true })
    const trigger = sidebar.getByRole('button', { name: '活动中心', exact: true })
    const hub = page.getByRole('region', { name: '活动目录', exact: true }).filter({ visible: true })
    const find = hub.getByLabel('搜索活动或权益')
    const activity = name => hub.getByRole('link', { name, exact: true })
    const body = page.locator('.panel-page')
    async function openDirectory(expand = false) {
      if (mobile && !await sidebar.isVisible()) await page.getByRole('button', { name: '打开导航' }).click()
      await trigger.waitFor()
      if (expand) await trigger.press('Enter')
      await hub.waitFor()
      assert.equal(await trigger.getAttribute('aria-expanded'), 'true')
      assert.equal(await trigger.getAttribute('aria-controls'), await hub.getAttribute('id'))
    }
    async function checkSelected(href) {
      await openDirectory()
      await hub.locator('a[aria-current=page][href="' + href + '"]').waitFor()
      const current = hub.locator('a[aria-current=page]')
      assert.equal(await current.getAttribute('href'), href, width + ' 当前活动高亮')
      assert.equal(await page.locator('.panel-page-title').innerText(), directory.find(item => item.href === href).label)
    }
    async function visit(entry, keyboard = false) {
      const link = activity(entry.label)
      if (keyboard) await link.press('Enter')
      else await link.click()
      await page.waitForURL(base + entry.href)
      await page.locator('.panel-page-title').filter({ hasText: entry.label }).waitFor()
      if (mobile) await sidebar.waitFor({ state: 'hidden' })
      await body.locator('.opening-view').waitFor({ state: 'hidden' })
      const slug = entry.href.split('/').at(-1)
      const legacy = ACTIVITY_ENTRIES.find(item => activityHref(item.slug) === entry.href)
      if ((legacy && slug !== 'checkin') || slug === 'lingxi-welfare') {
        const frame = body.locator('.panel-frame-ready iframe:visible')
        await frame.waitFor()
        const shared = ['lingxi-welfare', 'native-group', 'wechat-checkin', 'star-day', 'net-age', 'seven-day', 'member-benefits', 'information'].includes(slug)
        const prefix = shared ? '/api/modules/cmcc-1' : '/api/workspace/activities-app'
        assert.equal(new URL(await frame.getAttribute('src'), base).pathname, prefix + (legacy?.path ?? '/lingxi-welfare'))
      } else {
        const expected = {
          benefits: '今日进度', checkin: '号码签到记录', 'cloud-drive': '云盘概况', activities: '活动计划与记录',
        }[slug]
        if (expected) await body.getByRole('region', { name: expected, exact: true }).waitFor()
        else await body.getByRole('combobox', { name: '活动账号' }).waitFor()
      }
      await overflow()
      await checkSelected(entry.href)
    }
    const overviewContent = body.locator('.catalog')
    for (const name of ['今日进度', '下次执行', '全球通同步']) {
      await overviewContent.getByRole('region', { name, exact: true }).waitFor()
    }
    assert.equal(await overviewContent.getByRole('button').count(), 4)
    assert.equal(await overviewContent.getByRole('link').count(), 1)
    assert.equal(await overviewContent.getByRole('link', { name: '全球通查询' }).getAttribute('href'), '/v2/benefits/global-telecom')
    await checkSelected(ACTIVITIES)
    await find.waitFor()
    assert.equal(await body.getByLabel('搜索活动或权益').count(), 0)
    assert.equal(await body.locator('a[href]').evaluateAll((links, hrefs) =>
      links.filter(a => hrefs.includes(a.getAttribute('href'))).length, directory.map(item => item.href)), 0,
      '概览内容不应再复制活动目录或工具链接')
    assert.equal(await sidebar.getByRole('link', { name: '活动中心', exact: true }).count(), 0)
    assert.equal(await page.getByRole('link', { name: /工作台版|经典版|^移动工作台$|^活动工作台$/ }).count(), 0)
    await trigger.press('Space')
    await hub.waitFor({ state: 'hidden' })
    assert.equal(await trigger.getAttribute('aria-expanded'), 'false')
    await openDirectory(true)
    await find.fill('周三')
    const recharge = catalog.find(item => item.href === '/v2/activities/recharge')
    assert.equal(await activity(recharge.label).getAttribute('href'), recharge.href)
    assert.equal(await hub.getByRole('link').count(), 1)
    await find.fill('不存在的功能')
    await hub.getByRole('button', { name: '重置搜索' }).click()
    assert.equal(await find.inputValue(), '')
    assert.ok(await find.evaluate(node => node === document.activeElement), '重置后应继续在搜索框输入')
    const links = await hub.getByRole('link').evaluateAll(nodes => nodes.map(node => node.getAttribute('href')))
    assert.equal(new Set(links).size, 18, '概览、15 个活动和 2 个工具均应只有一个入口')
    assert.deepEqual(links.sort(), directory.map(item => item.href).sort())
    for (const { label, href } of directory) assert.equal(await activity(label).getAttribute('href'), href)
    assert.ok(links.includes('/v2/activities/native-group'))
    await page.screenshot({ path: folder + '/' + width + '-activity-menu.png' })
    await overflow()
    await visit(recharge, true)
    await page.reload()
    await body.locator('.panel-frame-ready iframe:visible').waitFor()
    await checkSelected(recharge.href)
    await page.screenshot({ path: folder + '/' + width + '-current.png' })
    if (!mobile) {
      await page.getByRole('button', { name: '折叠导航' }).click()
      await page.getByRole('button', { name: '展开导航' }).waitFor()
      await openDirectory(true)
      await checkSelected(recharge.href)
      // Ant Popover 挂载时已可定位，实际还在屏幕外定位和做进入动画。
      await page.waitForFunction(() => {
        const popup = document.querySelector('.activity-menu-popup')
        const input = popup?.querySelector('input[aria-label="搜索活动或权益"]')
        if (!input || getComputedStyle(popup).opacity !== '1') return false
        if (popup.getAnimations({ subtree: true }).some(animation => animation.playState === 'running')) return false
        const { top, right, bottom, left } = input.getBoundingClientRect()
        return left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight
          && document.elementFromPoint((left + right) / 2, (top + bottom) / 2) === input
      })
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '搜索活动或权益')
      await page.screenshot({ path: folder + '/' + width + '-compact.png' })
      await overflow()
      await page.keyboard.press('Escape')
      await hub.waitFor({ state: 'hidden' })
      assert.equal(await trigger.getAttribute('aria-expanded'), 'false')
      assert.ok(await trigger.evaluate(node => node === document.activeElement), 'Esc 后焦点应回到活动中心按钮')
      await openDirectory(true)
      await activity('星动日').press('Enter')
      await page.waitForURL(base + '/v2/activities/star-day')
      await hub.waitFor({ state: 'hidden' })
      await page.getByRole('button', { name: '展开导航' }).click()
      await checkSelected('/v2/activities/star-day')
    }
    // 在常用桌面和手机尺寸逐项进入，另外两个临界宽度验证入口与跳转的代表场景。
    const destinations = width === 1440 || width === 390 ? [...catalog, ...ACTIVITY_TOOLS] : [catalog[0], ACTIVITY_TOOLS[1]]
    for (const item of destinations) {
      if (item.href !== recharge.href && new URL(page.url()).pathname !== item.href) await visit(item)
    }
    await visit(overview)
    await overflow()

    // 侧栏、抽屉和浮层的可用高度不同。深链打开最后一项后，无须手动滚动就能看到高亮。
    await page.setViewportSize({ width, height: 630 })
    const last = ACTIVITY_TOOLS.at(-1)
    await page.goto(base + last.href)
    await body.locator('.panel-frame-ready iframe:visible').waitFor()
    if (width === 1024) {
      await page.getByRole('button', { name: '折叠导航' }).click()
      await openDirectory(true)
    }
    await checkSelected(last.href)
    await page.waitForFunction(() => {
      const selected = [...document.querySelectorAll('.activity-submenu [aria-current="page"]')]
        .find(link => link.getClientRects().length)
      if (!selected) return false
      const viewport = selected.closest('.panel-navigation') ?? selected.closest('.activity-submenu')
      const frame = viewport.getBoundingClientRect()
      const rect = selected.getBoundingClientRect()
      return rect.top >= frame.top && rect.bottom <= frame.bottom
        && selected.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
    })
    assert.equal(await page.evaluate(() => window.scrollY), 0)
    await page.close()
  }
  assert.deepEqual(errors, [])
  console.log('统一入口、旧链接映射、号码筛选、首次与刷新失败、记录与授权、活动中心菜单 18 项、路由高亮、搜索与键盘操作在四种宽度验证通过。')
} finally { await browser.close() }
