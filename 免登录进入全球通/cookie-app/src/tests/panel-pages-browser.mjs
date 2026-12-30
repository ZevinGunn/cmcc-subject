import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { chromium } from 'playwright'
import { PANEL_ENTRIES } from '../v2/lib/panelNavigation.ts'

// 独立合成数据，拦截全部接口和外部请求，逐页检查不会触发真实业务。
const base = process.env.WORKSPACE_TEST_BASE || 'http://127.0.0.1:4187'
assert.match(base, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/)
const output = process.env.PANEL_PAGES_SCREENSHOTS || '/tmp/cmcc-panel-pages'
const widths = (process.env.PANEL_TEST_WIDTHS || '1440,1024,390,320').split(',').map(Number)
const stamp = '2026-12-09T02:00:00Z'
const accounts = Array.from({ length: 16 }, (_, index) => ({ id: `fixture-${index}`, phoneMasked: `138****${String(index).padStart(4, '0')}`, displayPhone: `138****${String(index).padStart(4, '0')}`, label: index === 0 ? '测试账号长名称用于检查窄屏与表格折行' : `测试账号 ${index + 1}`, hasCookie: true, updatedAt: stamp, cookieUpdatedAt: stamp }))
const workspaceAccounts = accounts.map(account => ({ ...account, state: 'ready', source: 'snapshot', credentialKind: 'mobile_cache', sessionState: 'active', globalTokenAvailable: true, sessionCheckedAt: stamp }))
const tasks = [{ id: 'task-fixture', type: 'ck_maintenance', status: 'partial_success', totalCount: accounts.length, completedCount: accounts.length, successCount: accounts.length - 1, failedCount: 1, scopeType: 'selected_accounts', createdAt: stamp, updatedAt: stamp, finishedAt: stamp, items: [] }]
const schedules = [{ id: 'schedule-fixture', name: '测试计划长名称用于检查换行与操作按钮位置', action: 'ck_maintenance', times: ['09:00'], enabled: true, timezone: 'Asia/Shanghai', createdAt: stamp, updatedAt: stamp }]
const users = [{ id: 'user-fixture', username: '测试用户长名称用于检查用户管理布局', permissions: {}, accountCount: accounts.length, inviteCount: 1, createdAt: stamp, updatedAt: stamp }]
const campaign = { settings: { enabled: true, accountIds: accounts.map(account => account.id), weekdays: [2, 4], startTime: '09:59:59.100', endTime: '10:00:05.000', reminderTime: '09:50:00.000', burstCount: 6 }, phrase: { date: '2026-12-09', message: '界面合成测试口令' }, serverTime: stamp, tasks: [], runs: [], notifications: [], notificationsEnabled: true }
const overview = { refreshedAt: stamp, cache: { status: 'live', expiresAt: '2026-12-10T02:00:00Z' }, identity: { phoneMasked: accounts[0].phoneMasked, levelCode: '4' }, xdr: { availableCount: 0, freeCount: 0, paidCount: 0, claimedProductIds: [] }, sign: { reSignRemaining: 0, days: [] }, errors: {}, blindBox: { drawTotal: 0, drawRemaining: 0, drawUsed: 0, drawAllowed: false, drawLimit: 2, tasks: [], prizes: [] } }
const requests = new Set(), failures = [], pages = [], interactions = []
const embeddedControls = await fs.readFile(new URL('../../deploy/modules/panel.js',import.meta.url),'utf8')
const summaryUrl = '/api/modules/cmcc-1/api/checkin/summary'
await fs.mkdir(output, { recursive: true })
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })

function fixture(path) {
  if (path === '/api/admin/panel-health') return {database:true,checkedAt:Date.now(),scheduler:{started:true,lastTick:Date.now()},observation:{origin:true,edge:true,appAt:Date.now(),localProxy:false},release:{revision:'test',builtAt:stamp}}
  if (path === '/api/workspace/activities-app/recharge/api/plans') return {plans:[{id:'p',enabled:true,name:'周三充值日',start_time:'08:00:00',account_ids:[]}]}
  if (path === '/api/workspace/activities-app/recharge/api/plans/runs') return {
    items: [{ id: 'recent', name: '样例周计划', mode: 'test', start_at: stamp, account_count: 16, submissions: 0, notified: false }],
  }
  if (path === '/api/admin/me') return { admin: { username: '界面测试管理员' } }
  if (path === '/api/access-logs/page-view') return {}
  if (path === '/api/accounts' || path === '/api/auth/accounts') return { accounts }
  if (path === '/api/tasks/list') return { tasks,summary:{day:stamp.slice(0,10),runningCount:1,todayFinishedTasks:61,todaySuccessfulItems:59} }
  if (path === '/api/tasks/schedules/list') return { schedules }
  if (path === '/api/access-logs') return { logs: [{ id: 'audit-fixture', actorType: 'admin', actorName: '测试管理员', feature: '账号查询', action: '长文本查询记录'.repeat(8), method: 'GET', path: '/fixture/' + 'long-segment/'.repeat(12), statusCode: 200, success: true, durationMs: 80, createdAt: stamp }], total: 1, features: ['账号查询'] }
  if (path === '/api/wed-puzzle/') return { accounts, job: null }
  if (path === '/api/lucky-three-day/accounts') return { accounts }
  if (/^\/api\/lucky-three-day\/[^/]+\/status$/.test(path)) return { sign: { taskId: 1, accumulateCount: 0, signToday: false, limitCount: false, rewards: [] }, activity: { id: 1, name: '测试活动', type: 1, description: '测试规则', batches: [] }, sessionReused: true }
  if (path.endsWith('/global-telecom/overview')) return { account: accounts[0], overview }
  if (path === '/api/accounts/public/links') return { links: [{ linkId: 'fixture-link-123456789', createdAt: stamp, updatedAt: stamp, accountCount: accounts.length, url: base + '/public?link=fixture-link-123456789', pushplusEnabled: true, pushplusBound: true, notifyLogin: true, notifyCookieInvalid: true, notifyRushResult: true, redirectEnabled: false }] }
  if (path === '/api/accounts/public/link/fixture-link-123456789/accounts') return { accounts }
  if (path === '/api/auth/admin/users') return { users }
  if (path === '/api/auth/admin/policy') return { policy: { usernameAllowlist: [], usernameBlocklist: [], defaultResetPassword: 'fixture-only' } }
  if (path === '/api/auth/admin/users/user-fixture/accounts') return { user: users[0], accounts, linkedInvites: [] }
  if (path === '/api/announcements/admin') return { announcements: [{ id: 'announcement-fixture', title: '测试公告标题用于检查长文本换行'.repeat(3), contentHtml: '<p>测试公告正文</p>', level: 'strong', important: true, enabled: true, publishAt: stamp, createdAt: stamp, updatedAt: stamp, status: 'active' }] }
  if (path === '/api/admin/database-maintenance') return { enabled: true, backupEnabled: true, cleanupEnabled: true, backupIntervalHours: 24, cleanupIntervalHours: 24, retentionDays: {}, backup: { running: false, lastSuccessAt: stamp }, cleanup: { running: false, lastSuccessAt: stamp } }
  if (path === '/api/business-order/defaults') return { productCode: 'fixture', pageId: 'fixture', touchCode: 'fixture' }
  if (path === '/api/retail-products/tasks') return { tasks: [] }
  if (path === '/api/retail-products/products') return { products: [], total: 0 }
  if (path === '/api/retail-products/schedules') return { schedules: [] }
  if (path === '/api/workspace/v1/status') return { enabled: true, available: true, canManageCommands: true, capabilities: ['mobile_har'] }
  if (path === '/api/workspace/v1/number-pool') return {day:new Date(Date.now()+28800000).toISOString().slice(0,10), numbers:workspaceAccounts.map((a,index)=>({...a,health:'unconfirmed',welfareToday:'completed',checkinToday:index<14?'signed':index===14?'unknown':'unsigned',sources:[{...a,kind:a.credentialKind},{...a,id:'module-'+a.id,kind:'module'}]})) }
  if (path.endsWith('/integration/number-activities')) return {actions:[]}
  if (path === '/api/workspace/v1/accounts') return { accounts: workspaceAccounts }
  if (path === '/api/workspace/v1/activity-ledger') return { plans: [], records: [], page: 1, hasMore: false, unavailable: [] }
  if (path === '/api/workspace/v1/candidate-accounts') return { accounts: [] }
  if (path === '/api/workspace/v1/lingxi/conversations') return { conversations: [{ id: 'conversation-fixture', accountId: accounts[0].id, updatedAt: stamp }] }
  if (path === '/api/workspace/v1/lingxi/tasks') return { tasks: [] }
  if (path === '/api/workspace/v1/lingxi/campaign') return campaign
  if (path === '/api/workspace/v1/cloud-drive') return { revision: 'fixture', accounts: workspaceAccounts, activities: [{ id: 'checkin', title: '云盘签到（测试）', availability: 'ready' }] }
  if (path.endsWith('/integration/status')) return { revision: 'fixture', background: false, accounts: workspaceAccounts.map(account => ({ id: account.id, phone_masked: account.phoneMasked, status: 'ready' })) }
  if (path.endsWith('/integration/logs')) return { logs: [{ id: 'log-fixture', path: '/api/long-path/' + 'segment/'.repeat(18), method: 'GET', startedAt: 1796781600, finishedAt: 1796781601, httpStatus: 200, message: '界面测试响应', code: '0' }] }
  return undefined
}

try {
  for (const width of widths) {
    const height = width === 320 ? 640 : width < 576 ? 844 : 960
    const page = await browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce', serviceWorkers: 'block' })
    let currentPath = ''
    let moduleReads = []
    let announcementsMode = 'normal'
    let hasSaveFailed = true
    let announcementWrites = 0
    page.on('pageerror', error => failures.push({ width, path: currentPath, reason: error.message }))
    await page.context().routeWebSocket('**/*', socket => socket.close())
    await page.context().route('**/*', async route => {
      const request = route.request(), url = new URL(request.url())
      if (url.origin !== base) return route.abort()
      if (!url.pathname.startsWith('/api/')) return route.continue()
      if (url.pathname.startsWith('/api/modules/cmcc-1/api/') && request.method() === 'GET') {
        moduleReads.push(url.pathname)
        requests.add('GET ' + url.pathname)
        if (url.pathname.endsWith('/panel-agenda')) return route.fulfill({json:{plans:[{source:'checkin',time:'08:00',enabled:true},{source:'welfare',time:'09:00',enabled:true}],missing:[]}})
        if (url.pathname === summaryUrl) return route.fulfill({ json: { day: '2026-12-22', server_time: '2026-12-22T11:11:11+08:00', accounts: [] } })
        if (url.pathname === '/api/modules/cmcc-1/api/activity-account-counts') return route.fulfill({json:{available:16,total:16}})
        if (url.pathname === '/api/modules/cmcc-1/api/accounts') return route.fulfill({json:{accounts:[]}})
      }
      if ((url.pathname.startsWith('/api/workspace/activities-app/') || url.pathname.startsWith('/api/modules/cmcc-1/')) && request.resourceType() === 'document' && request.method() === 'GET') {
        if (url.pathname.endsWith('/lingxi-welfare')) {
          return route.fulfill({contentType:'text/html',body:`<!doctype html><body data-workspace="lingxi-welfare"><h1>合成活动页面</h1>
            <div class="lw-top-grid"><section class="lw-accounts-card">选择号码</section></div>
            <section><div id="lw-progress-list">
              <article class="lw-acc-row"><span class="lw-badge">今日已完成</span></article>
              <article class="lw-acc-row"><span class="lw-badge">昨日已完成</span></article>
            </div></section>
            <section><div id="lw-log-box"></div></section><script>${embeddedControls}</script>`})
        }
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="zh-CN"><body data-workspace="fixture"><h1>合成活动页面</h1><p>实际活动导航和布局由 panel-activities-browser.mjs 验证。</p></body></html>' })
      }
      let payload = fixture(url.pathname)
      if (payload === campaign && url.searchParams.get('view') === 'notifications') {
        payload = { notificationsEnabled: true, notifications: ['submitted','failed'].map((state,i) => ({
          id: String(i), title: '演示通知 ' + i, state, updatedAt: stamp,
        })) }
      }
      requests.add(request.method() + ' ' + url.pathname)
      if (url.pathname === '/api/announcements/admin') {
        if (request.method() === 'POST') {
          announcementWrites++
          if (hasSaveFailed) return route.fulfill({ status: 503, json: { ok: false, message: '合成公告保存失败' } })
          payload = { announcement: { ...request.postDataJSON(), id: 'created-fixture', createdAt: stamp, updatedAt: stamp, status: 'active' } }
        } else if (announcementsMode === 'error') return route.fulfill({ status: 503, json: { ok: false, message: '合成公告刷新失败' } })
        else if (announcementsMode === 'empty') payload = { announcements: [] }
      } else if (!['GET', 'HEAD'].includes(request.method()) && url.pathname !== '/api/access-logs/page-view' && !/^\/api\/lucky-three-day\/fixture-\d+\/status$/.test(url.pathname) && !/^\/api\/accounts\/fixture-\d+\/global-telecom\/overview$/.test(url.pathname)) payload = undefined
      if (payload === undefined) {
        failures.push({ width, path: currentPath, reason: `未模拟接口 ${request.method()} ${url.pathname}` })
        return route.fulfill({ status: 503, json: { ok: false, message: '测试接口未配置' } })
      }
      return route.fulfill({ json: url.pathname.includes('/activities-app/') ? payload : { ok: true, data: payload } })
    })
    async function withinViewport(locator) {
      await locator.scrollIntoViewIfNeeded()
      const box = await locator.boundingBox()
      assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width + 1 && box.y + box.height <= height + 1, '操作控件应在视口内可见')
    }
    async function inspectControls(path) {
      const expectedRead = {
        '/v2': '/api/modules/cmcc-1/api/activity-account-counts',
        '/v2/modules/lingxi-welfare': '/api/modules/cmcc-1/api/activity-account-counts',
        '/v2/activities/checkin': summaryUrl,
        '/v2/modules/accounts': '/api/modules/cmcc-1/api/accounts',
      }[path]
      const expected=expectedRead?[expectedRead]:[]
      if (['/v2','/v2/calendar','/v2/benefits'].includes(path)) expected.push('/api/modules/cmcc-1/api/panel-agenda')
      assert.deepEqual([...moduleReads].sort(), expected.sort(), '只读取本页展示的数据，每次进入只请求一次')
      if (path === '/v2') {
        assert.match(await page.locator('.desk-metrics').innerText(),/今日已结束 61 批/)
        assert.equal(await page.locator('.hub-person').count(),2)
        await page.locator('.hub-controls').getByText('全部 16').click()
        assert.equal(await page.locator('.hub-person').count(),6)
        await page.locator('.hub-cards button').nth(1).click()
        assert.equal(await page.locator('.hub-person').count(),0)
        await page.getByRole('button',{name:'界面主题'}).click()
        await page.getByRole('menuitem',{name:'深色'}).click()
        await page.locator('.panel-app[data-color=dark]').waitFor()
        await page.screenshot({path:output+'/'+width+'-night.png',fullPage:true})
        await page.getByRole('button',{name:'界面主题'}).click()
        await page.getByRole('menuitem',{name:'浅色'}).click()
        await page.locator('.panel-app[data-color=light]').waitFor()
      }
      if (path === '/v2/tasks') {
        await page.getByRole('link',{name:'活动时间线'}).click()
        await page.getByRole('link',{name:/样例周计划/}).waitFor()
        await page.getByRole('button',{name:'通知',exact:true}).click()
        assert.equal(await page.locator('.hub-notice').count(),2)
        assert.equal(await page.locator('.hub-notice').getByText(/样例周计划/).count(),0)
        const [download] = await Promise.all([
          page.waitForEvent('download'),page.getByRole('button',{name:'导出筛选结果'}).click()
        ])
        const report = await fs.readFile(await download.path(),'utf8')
        assert.match(report,/演示通知 0/)
        assert.doesNotMatch(report,/样例周计划/)
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false)
        await page.getByRole('link',{name:'通用任务'}).click()
        interactions.push({width,path,cases:['活动时间线分源查询与导出']})
      }
      if (path === '/v2/calendar') {
        await page.getByRole('button',{name:'全部计划'}).click()
        assert.equal(await page.locator('.hub-plan').count(),5)
        assert.equal(await page.locator('.hub-plan').filter({hasText:'周三充值日'}).getByRole('link',{name:'记录'}).getAttribute('href'),'/v2/activities/recharge?tab=tasks')
        await page.getByRole('button',{name:'按日期查看'}).click()
        await page.locator('.hub-week button').last().click()
        assert.equal(await page.locator('.hub-week button[aria-pressed=true]').count(),1)
        interactions.push({width,path,cases:['跨来源计划和日期切换']})
      }
      if (path === '/v2/notifications') {
        assert.equal(await page.locator('.hub-notice').count(),2)
        await page.getByRole('button',{name:'异常与待核对'}).click()
        assert.equal(await page.locator('.hub-notice').count(),1)
        assert.match(await page.locator('.hub-notice').innerText(),/提交失败/)
        interactions.push({width,path,cases:['通知状态筛选']})
      }
      if (path === '/v2/activities/checkin') {
        assert.equal(await page.locator('.panel-page iframe').count(), 0, '签到概览应由面板直接渲染')
        assert.equal(await page.locator('.panel-page [role=alert]').count(), 0)
        await page.getByRole('tab', { name:'今日签到', selected:true }).waitFor()
        await page.getByText('暂无可用号码', { exact: true }).waitFor()
        assert.equal(await page.getByRole('link', { name: '前往账号中心' }).getAttribute('href'), '/v2/modules/accounts')
      }
      if (path === '/v2/modules/lingxi-welfare') {
        const inner = page.frameLocator('.panel-frame-ready iframe')
        await inner.getByRole('tab',{name:'打卡记录'}).click()
        await inner.getByLabel('福利官结果筛选').selectOption('done')
        assert.equal(await inner.locator('.lw-acc-row:visible').count(),1)
        await page.getByRole('button',{name:'选择参与号码'}).click()
        assert.equal(await inner.locator('.lw-accounts-card:focus').count(),1)
        await inner.locator('body').evaluate(el=>{el.ownerDocument.defaultView.panelWelfare={version:2}})
        await page.getByRole('button',{name:'选择参与号码'}).click()
        await page.getByText(/当前福利官版本无法定位号码/).waitFor()
        interactions.push({width,path,cases:['福利官按当日完成筛选、定位与旧版本提示']})
      }
      if (path === '/v2/modules/accounts') {
        const directory = page.getByRole('region', { name: '号码状态与活动' })
        await directory.getByRole('button', { name: '导入 HAR 抓包' }).waitFor()
        assert.equal(await page.locator('.panel-page iframe').count(), 0)
      }
      const moduleFrame = {
        '/v2/activities/native-group': '/api/modules/cmcc-1/native-group',
        '/v2/activities/wechat-checkin': '/api/modules/cmcc-1/checkin/wechat',
      }[path]
      if (moduleFrame) {
        const frame = page.locator('.panel-frame-ready iframe:visible')
        assert.equal(await frame.count(), 1)
        assert.equal(new URL(await frame.getAttribute('src'), base).pathname, moduleFrame)
      }
      const lists = {
        '/v2/links': '/api/accounts/public/links', '/v2/users': '/api/auth/admin/users',
        '/v2/audit': '/api/access-logs', '/v2/product-query': '/api/retail-products/products',
      }
      if (lists[path]) {
        assert.equal(await page.locator('.panel-page button').filter({hasText: /^刷新(列表|访问日志)?$/}).count(), 0)
        await Promise.all([
          page.waitForResponse(resp => new URL(resp.url()).pathname === lists[path] && resp.ok(), {timeout: 5000}),
          page.getByRole('button', { name: '刷新面板', exact: true }).click(),
        ])
        interactions.push({width, path, cases: ['顶部刷新读取当前列表']})
      }
      if (path === '/v2/links') {
        const table = page.getByRole('region', { name: '专属链接列表' })
        const linkCell = table.getByRole('cell').filter({ hasText: 'fixture-link-123456789' })
        assert.ok((await linkCell.boundingBox()).width >= 230, '链接列应保留阅读宽度')
        if (width < 1400) {
          assert.ok(await table.evaluate(node => node.scrollWidth > node.clientWidth), '窄屏应在列表内部横向滚动')
          await table.focus()
          await page.keyboard.press('End')
          await table.evaluate(node => { node.scrollLeft = node.scrollWidth })
        }
        const expand = table.getByRole('button', { name: '查看账号', exact: true })
        await withinViewport(expand)
        await expand.click()
        await table.getByText('推送配置', { exact: true }).waitFor()
        await page.screenshot({ path: `${output}/${width}-links-expanded.png`, fullPage: true })
        await table.getByRole('button', { name: '收起账号', exact: true }).click()
        interactions.push({ width, path, cases: ['链接列宽', '局部横向滚动', '账号配置展开收起'] })
      }
      if (path === '/v2/users') {
        for (const [trigger, name] of [['token 工具', '全球通 token 置换'], ['注册策略', '注册策略']]) {
          await page.getByRole('button', { name: trigger, exact: true }).click()
          const dialog = page.getByRole('dialog', { name, exact: true })
          await dialog.waitFor()
          await withinViewport(dialog.getByRole('button', { name: '关闭', exact: true }))
          await page.keyboard.press('Shift+Tab')
          assert.ok(await dialog.evaluate(node => node.contains(document.activeElement)), '焦点应留在弹窗内')
          await page.screenshot({ path: `${output}/${width}-users-${trigger === '注册策略' ? 'policy' : 'token'}.png`, fullPage: true })
          await page.keyboard.press('Escape')
          await dialog.waitFor({ state: 'hidden' })
        }
        if (width < 768) await page.getByRole('button').filter({ hasText: users[0].username }).click()
        else await page.getByRole('button', { name: '详情', exact: true }).click()
        const detail = page.getByRole('dialog', { name: '用户详情', exact: true })
        await detail.waitFor()
        await withinViewport(detail.getByRole('button', { name: '关闭', exact: true }))
        await detail.getByRole('button', { name: '资料/权限', exact: true }).click()
        const settings = page.getByRole('dialog', { name: '用户资料与权限', exact: true })
        await settings.waitFor()
        await page.screenshot({ path: `${output}/${width}-users-permissions.png`, fullPage: true })
        await page.keyboard.press('Escape')
        await settings.waitFor({ state: 'hidden' })
        interactions.push({ width, path, cases: ['token 工具', '注册策略', '用户详情', '资料权限', '键盘焦点与 Escape'] })
      }
      if (path === '/v2/announcements') {
        const edit = page.getByRole('button', { name: /^编辑 / })
        await withinViewport(edit)
        assert.ok(await edit.evaluate(node => { const clip = node.closest('.overflow-hidden').getBoundingClientRect(), box = node.getBoundingClientRect(); return box.right <= clip.right }), '编辑操作不能被列表裁切')
        await edit.click()
        const existing = page.getByRole('dialog', { name: '编辑公告', exact: true })
        assert.equal(await existing.getByLabel('标题', { exact: true }).inputValue(), fixture('/api/announcements/admin').announcements[0].title)
        await page.keyboard.press('Escape')
        await existing.waitFor({ state: 'hidden' })
        const create = page.getByRole('button', { name: '新建公告', exact: true })
        await create.click()
        const dialog = page.getByRole('dialog', { name: '新建公告', exact: true })
        await dialog.waitFor()
        await withinViewport(dialog.getByRole('button', { name: '保存公告', exact: true }))
        await dialog.getByRole('button', { name: '保存公告', exact: true }).click()
        await dialog.getByText('请输入公告标题', { exact: true }).waitFor()
        await withinViewport(dialog.getByRole('alert'))
        assert.equal(announcementWrites, 0, '未通过校验不能发起保存')
        await dialog.getByLabel('标题', { exact: true }).fill('合成公告用于验证保存失败时保留草稿')
        await dialog.getByRole('button', { name: '保存公告', exact: true }).click()
        await dialog.getByText('合成公告保存失败', { exact: true }).waitFor()
        assert.equal(await dialog.getByLabel('标题', { exact: true }).inputValue(), '合成公告用于验证保存失败时保留草稿')
        await page.screenshot({ path: `${output}/${width}-announcement-editor.png`, fullPage: true })
        await dialog.getByRole('button', { name: '保存公告', exact: true }).focus()
        await page.keyboard.press('Tab')
        assert.equal(await dialog.getByRole('button', { name: '关闭', exact: true }).evaluate(node => node === document.activeElement), true, 'Tab 应回到弹窗首项')
        hasSaveFailed = false
        await dialog.getByRole('button', { name: '保存公告', exact: true }).click()
        await dialog.waitFor({ state: 'hidden' })
        await page.getByText('公告已创建', { exact: true }).waitFor()
        announcementsMode = 'error'
        await page.getByRole('button', { name: '刷新面板', exact: true }).click()
        await page.getByText('合成公告刷新失败', { exact: true }).waitFor()
        assert.ok(await page.getByRole('button', { name: /^编辑 / }).count(), '刷新失败保留公告')
        announcementsMode = 'empty'
        await page.getByRole('button', { name: '刷新面板', exact: true }).click()
        await page.getByText('还没有公告', { exact: true }).waitFor()
        announcementsMode = 'normal'
        await page.getByRole('button', { name: '刷新面板', exact: true }).click()
        await edit.waitFor()
        interactions.push({ width, path, cases: ['列表操作可达', '编辑内容', '字段校验', '保存失败保留草稿', '合成保存成功', '焦点循环', '刷新失败保留数据', '空列表与恢复'] })
      }
    }
    for (const entry of PANEL_ENTRIES) {
      currentPath = entry.href
      moduleReads = []
      const label = entry.href.replace(/^\/v2\/?/, '').replaceAll('/', '-') || 'dashboard'
      try {
        await page.goto(base + entry.href)
        await page.locator('.panel-page').waitFor()
        await page.waitForLoadState('networkidle')
        assert.equal(await page.locator('.panel-page h1:visible').count(), 0, '页面主标题由顶部导航统一展示')
        assert.equal(await page.locator('.panel-topbar h1:visible').count(), 1, '顶部保留一个主标题')
        assert.equal(await page.getByRole('link', { name: /经典版|工作台版/ }).count(), 0, '统一面板只展示功能入口')
        const viewTabs = page.locator('.panel-views a')
        if (await viewTabs.count()) {
          assert.equal(await viewTabs.evaluateAll(links => new Set(links.map(a => a.offsetTop)).size), 1, '账号与对话视图在窄屏保持单行')
          const activeSelect=await page.locator('.panel-views select').evaluateAll(nodes=>nodes.filter(el=>el.value).length)
          assert.equal(await page.locator('.panel-views a[aria-current="page"]').count()+activeSelect, 1, '只高亮当前视图')
        }
        const headings = await page.locator('.panel-topbar h1, .panel-page h1, .panel-page h2').allTextContents()
        assert.ok(headings[0]?.trim(), '面板主标题不能为空')
        if (entry.href === '/v2/activities/checkin') {
          await page.getByRole('region', {name:'号码签到记录'}).waitFor()
          await page.getByRole('button', {name:'批量签到', exact:true}).waitFor()
        } else if (entry.href === '/v2/workspace/activities') {
          await page.getByRole('region', {name:'活动计划与记录'}).getByText('暂无定时计划').waitFor()
          assert.equal(await page.locator('.panel-page iframe').count(), 0)
        } else if (headings.length === 1) {
          const frame = page.frameLocator('.panel-page .panel-frame-ready iframe:visible')
          assert.equal(await frame.getByRole('heading', { name: '合成活动页面' }).count(), 1, '内嵌页应加载完成并展示内容')
        }
        const overflow = await page.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth, elements: [...document.querySelectorAll('.panel-page *')].filter(node => { const box = node.getBoundingClientRect(); return box.width > 0 && box.right > innerWidth + 1 && !node.closest('.ant-table-content,.ant-table-body,[class*="overflow-x-auto"],[class*="overflow-auto"]') }).slice(0, 8).map(node => ({ tag: node.tagName, className: node.className, text: node.textContent?.slice(0, 60) })) }))
        if (overflow.scroll > width) failures.push({ width, path: currentPath, reason: '横向溢出', ...overflow })
        const screenshot = `${output}/${width}-${label}.png`
        await page.screenshot({ path: screenshot, fullPage: true })
        pages.push({ width, path: entry.href, label: entry.label, headings, screenshot })
        await inspectControls(entry.href)
        console.log(`${width} ${entry.href}: 已检查`)
      } catch (error) { failures.push({ width, path: currentPath, reason: error.message }) }
    }
    await page.close()
  }
} finally {
  await browser.close()
  await fs.writeFile(`${output}/report.json`, JSON.stringify({ pages, interactions, failures, requests: [...requests] }, null, 2))
}
console.log(`逐页检查 ${pages.length} 项，问题 ${failures.length} 项；${output}/report.json`)
assert.deepEqual(failures, [])
