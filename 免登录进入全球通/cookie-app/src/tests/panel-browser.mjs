import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { chromium } from 'playwright'

// 所有接口均为合成数据；非白名单请求直接失败，避免误触真实业务。
const base = process.env.WORKSPACE_TEST_BASE || 'http://127.0.0.1:4187'
assert.match(base, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/)
const output = '/tmp/cmcc-panel-check'
await fs.mkdir(output, { recursive: true })
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const issues = []
try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 960 }, reducedMotion: 'reduce', serviceWorkers: 'block' })
    page.setDefaultTimeout(9000)
    page.on('pageerror', error => issues.push(error.message))
    let accountLoads = 0, taskLoads = 0, failAccounts = false, scheduleWrites = 0
    const taskSubmissions = [], scheduleSubmissions = [], historyAccounts = []
    let failTaskSubmission = true
    const stamp = new Date().toISOString()
    const accounts = Array.from({ length: 24 }, (_, i) => ({ id: `fixture-${i}`, label: `测试号码 ${i + 1}`, phoneMasked: `138****${String(i).padStart(4, '0')}`, hasCookie: true, cookieUpdatedAt: stamp, updatedAt: stamp }))
    const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
    const numbers = accounts.slice(0, 16).map(({ id, phoneMasked }, index) => ({
      id, phoneMasked, health: index < 13 ? 'valid' : 'unconfirmed', sources: [{ id, kind: 'module' }],
      checkinToday: index < 13 ? 'signed' : 'unknown', welfareToday: index < 13 ? 'completed' : 'unknown',
    }))
    const views = { summary: { plans: [] }, notifications: { notificationsEnabled: true, notifications: [] }, runs: { runs: [] } }
    const tasks = ['running', 'success'].map((status, i) => ({ id: `task-${i}`, type: 'ck_maintenance', status, totalCount: 24, completedCount: status === 'running' ? 12 : 24, successCount: status === 'running' ? 10 : 24, failedCount: status === 'running' ? 2 : 0, scopeType: 'all_accounts', createdAt: stamp, updatedAt: stamp, finishedAt: status === 'success' ? stamp : undefined, message: '合成结果', items: [] }))
    let schedule = { id: 'plan-fixture', name: '合成定时计划', action: 'ck_maintenance', times: ['09:00'], timezone: 'Asia/Shanghai', enabled: true, createdAt: stamp, updatedAt: stamp }
    await page.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url())
      if (url.origin !== base) { issues.push(`外部请求：${url.origin}`); return route.abort() }
      if (!url.pathname.startsWith('/api/')) return route.continue()
      if (request.method() === 'GET') {
        if (url.pathname === '/api/modules/cmcc-1/api/activity-account-counts') return route.fulfill({ json: { available: 13, total: 16 } })
        if (url.pathname === '/api/modules/cmcc-1/api/panel-agenda') return route.fulfill({ json: { plans: [], missing: [] } })
        if (url.pathname === '/api/workspace/activities-app/recharge/api/plans') return route.fulfill({ json: { plans: [], configured: false } })
        if (url.pathname === '/api/workspace/v1/number-pool') return route.fulfill({ json: { ok: true, data: { day, numbers } } })
        const view = url.searchParams.get('view')
        if (url.pathname === '/api/workspace/v1/lingxi/campaign' && Object.hasOwn(views, view)) {
          return route.fulfill({ json: { ok: true, data: views[view] } })
        }
      }
      let data
      if (url.pathname === '/api/admin/me') data = { admin: { username: '面板测试' } }
      else if (url.pathname === '/api/access-logs/page-view') data = {}
      else if (url.pathname === '/api/accounts' && request.method() === 'GET') {
        accountLoads++
        if (failAccounts) return route.fulfill({ status: 503, json: { ok: false, message: '模拟账号刷新失败' } })
        data = { accounts }
      } else if (url.pathname === '/api/access-logs') data = { logs: [{ id: 'log-fixture', actorType: 'admin', actorName: '合成用户', feature: '合成查询', action: '读取记录', method: 'GET', path: '/fixture', statusCode: 200, success: true, durationMs: 20, createdAt: stamp }], total: 1, features: ['合成查询'] }
      else if (url.pathname === '/api/tasks/list' && request.method() === 'GET') {
        taskLoads++
        if (url.searchParams.get('view') === 'overview') {
          data = { tasks, summary: { day, runningCount: 1, todayFinishedTasks: 61, todaySuccessfulItems: 1459 } }
        } else {
          assert.equal(url.searchParams.get('view'), 'history')
          const accountId = url.searchParams.get('accountId')
          if (accountId) historyAccounts.push(accountId)
          const failed = tasks.filter(task => task.failedCount > 0)
          const visible = url.searchParams.get('status') === 'failed' ? failed : tasks
          const history = {
            counts: { all: tasks.length, failed: failed.length, active: 1, done: tasks.length - 1 },
            completed: visible.reduce((sum, task) => sum + task.completedCount, 0),
            success: visible.reduce((sum, task) => sum + task.successCount, 0),
          }
          data = { tasks: visible, history }
        }
      }
      else if (url.pathname === '/api/tasks/task-0') data = { task: tasks.find(task => task.id === 'task-0') }
      else if (url.pathname === '/api/tasks/task-1') {
        await new Promise(resolve => setTimeout(resolve, 800))
        data = { task: tasks.find(task => task.id === 'task-1') }
      }
      else if (url.pathname === '/api/tasks/ck-maintenance' && request.method() === 'POST') {
        taskSubmissions.push(request.postDataJSON())
        if (failTaskSubmission) return route.fulfill({ status: 503, json: { ok: false, message: '模拟任务创建失败' } })
        const task = { ...tasks[1], id: 'task-created', scopeType: 'selected_accounts' }
        tasks.unshift(task)
        data = { task, reused: false }
      }
      else if (url.pathname === '/api/tasks/task-created') data = { task: tasks.find(task => task.id === 'task-created') }
      else if (url.pathname === '/api/tasks/schedules/list') data = { schedules: [schedule] }
      else if (url.pathname === '/api/tasks/schedules' && request.method() === 'POST') {
        scheduleSubmissions.push(request.postDataJSON())
        data = { schedule: { ...schedule, ...request.postDataJSON(), id: 'plan-created' } }
      }
      else if (url.pathname === '/api/tasks/schedules/plan-fixture' && request.method() === 'PUT') {
        scheduleWrites++
        await new Promise(resolve => setTimeout(resolve, 250))
        schedule = { ...schedule, ...request.postDataJSON() }
        data = { schedule }
      } else { issues.push(`非预期接口：${request.method()} ${url.pathname}`); return route.abort() }
      return route.fulfill({ json: { ok: true, data } })
    })
    const noOverflow = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px 页面溢出`)
    const navigateMenu = async label => {
      await page.locator('.ant-drawer-mask:visible').waitFor({ state: 'hidden' })
      if (width < 992) await page.getByRole('button', { name: '打开导航', exact: true }).click()
      const nav = page.locator(width < 992 ? '.ant-drawer' : '.panel-desktop-sidebar')
        .getByRole('navigation', { name: 'V2 管理导航' }).filter({ visible: true })
      if (label === '活动概览') {
        const toggle = nav.getByRole('button', { name: '活动中心', exact: true })
        const directory = nav.getByRole('region', { name: '活动目录', exact: true })
        const previous = page.url()
        if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
        await directory.waitFor()
        assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
        await toggle.click()
        await directory.waitFor({ state: 'hidden' })
        assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
        assert.equal(page.url(), previous, '展开与收起目录不应切换页面')
        await toggle.click()
        await directory.getByRole('link', { name: label, exact: true }).click()
        if (width < 992) await nav.waitFor({ state: 'hidden' })
      } else await nav.getByRole('link', { name: label, exact: true }).click()
    }
    const showAccounts = async () => {
      const details = page.locator('details.hub-details')
      await details.waitFor()
      if (!await details.evaluate(node => node.open)) await details.locator('summary').click()
    }
    await page.goto(base + '/')
    await page.waitForURL(base + '/v2')
    await page.getByText('活动授权 13 / 16 可用').waitFor()
    await page.getByText('今日暂无批次', { exact: true }).waitFor()
    await page.getByText('今日已结束 61 批', { exact: true }).waitFor()
    await page.getByRole('heading', { name: '工作概览', exact: true }).waitFor()
    if (width < 992) {
      await page.getByRole('button', { name: '打开导航', exact: true }).click()
      await page.getByRole('button', { name: '关闭导航', exact: true }).click()
      await page.getByRole('button', { name: '关闭导航', exact: true }).waitFor({ state: 'hidden' })
    }
    await showAccounts()
    await page.getByRole('button', { name: '选择全部', exact: true }).click()
    await page.getByRole('button', { name: '配置执行 (24)', exact: true }).click()
    const taskDialog = page.getByRole('dialog', { name: '新建批量任务' })
    await taskDialog.waitFor()
    assert.match(await taskDialog.innerText(), /最终范围 24 个账号/)
    await noOverflow()
    await page.screenshot({ path: `${output}/${width}-task-dialog.png`, fullPage: true })
    await page.keyboard.press('Escape')
    await taskDialog.waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: '暂停实时', exact: true }).click()
    await page.waitForTimeout(300)
    const pausedLoads = taskLoads
    await page.waitForTimeout(2700)
    assert.equal(taskLoads, pausedLoads, '暂停实时后应停止任务轮询')
    const beforeRefresh = accountLoads
    await page.getByRole('button', { name: '刷新面板', exact: true }).click()
    await page.waitForFunction(() => !document.querySelector('.ant-spin-spinning'))
    assert.ok(accountLoads > beforeRefresh, '暂停期间仍可手动刷新')
    failAccounts = true
    await page.getByRole('button', { name: '刷新面板', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: '模拟账号刷新失败' }).waitFor()
    assert.ok(await page.getByLabel('账号与执行结果').getByText('138****0000', { exact: true }).count(), '刷新失败保留已有账号')
    failAccounts = false
    await page.getByRole('button', { name: '刷新面板', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: '模拟账号刷新失败' }).waitFor({ state: 'hidden' })
    await noOverflow()
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.mouse.move(0, 0)
    await page.getByRole('tooltip').filter({ hasText: '刷新面板' }).waitFor({ state: 'hidden' })
    await page.screenshot({ path: `${output}/${width}-dashboard.png`, fullPage: true })
    if (width >= 992) {
      await page.getByRole('button', { name: '折叠导航', exact: true }).click()
      await noOverflow()
      await page.getByRole('button', { name: '展开导航', exact: true }).click()
    }
    const openFinder = () => page.getByRole('button', { name: '搜索能力', exact: true }).filter({visible:true}).click()
    const finder = page.getByRole('dialog', {name: '搜索能力'})
    const search = finder.getByLabel('搜索页面或活动')
    await openFinder()
    await search.fill('账号中心')
    assert.equal(await finder.getByRole('link').count(), 1)
    await search.fill('不存在的功能')
    await finder.getByText('没有匹配的功能').waitFor()
    await search.fill('微信')
    await finder.getByRole('button', {name:'设为常用 微信渠道签到'}).click()
    await page.keyboard.press('Escape')
    await finder.waitFor({ state: 'hidden' })
    await page.reload()
    await page.getByRole('button', {name:'微信渠道签到',exact:true}).waitFor()
    await page.keyboard.press('Control+k')
    await search.fill('微信')
    await finder.getByRole('button',{name:'取消常用 微信渠道签到'}).click()
    await page.keyboard.press('Escape')
    await finder.waitFor({ state: 'hidden' })
    assert.equal(await page.locator('a[href$="/benefits/wed-puzzle"], .panel-pool-button').count(),0)
    await showAccounts()
    const lookup = page.getByLabel('搜索业务账号')
    await lookup.fill('0004')
    await page.getByRole('button',{name:'选择筛选结果'}).click()
    await page.getByRole('button',{name:'配置执行 (1)'}).waitFor()
    await lookup.fill('0001')
    await page.getByText('已选范围含 1 个', {exact:false}).waitFor()
    await page.getByRole('button',{name:'仅保留筛选内已选账号'}).click()
    assert.ok(await page.getByRole('button',{name:'配置执行 (0)'}).isDisabled())
    await navigateMenu('执行记录')
    await page.getByRole('heading', { name: '执行队列', exact: true }).waitFor()
    const filters = page.getByRole('group',{name:'筛选任务状态'})
    await filters.getByRole('button',{name:/含失败/}).click()
    await page.getByText('已完成 12 个账号项 · 成功率 83%').waitFor()
    assert.equal(await page.getByRole('button',{name:'查看详情'}).count(),1)
    await filters.getByRole('button',{name:/全部/}).click()
    await page.getByRole('button', { name: '查看详情', exact: true }).nth(1).waitFor()
    const taskDetailsResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/tasks/task-1')
    await page.getByRole('button', { name: '查看详情', exact: true }).last().click()
    const drawer = page.getByRole('dialog', { name: '任务详情' })
    await drawer.waitFor()
    await drawer.getByRole('button', { name: '复制有效 Token', exact: true }).waitFor()
    assert.match(await drawer.innerText(), /自动筛除过期、非全球通及已领取账号/)
    await page.keyboard.press('Escape')
    await drawer.waitFor({ state: 'hidden' })
    await taskDetailsResponse
    await drawer.waitFor({ state: 'hidden' })
    await noOverflow()
    await page.screenshot({ path: `${output}/${width}-tasks.png`, fullPage: true })
    await navigateMenu('自动化计划')
    await page.getByRole('heading', { name: '自动化计划', exact: true }).waitFor()
    await page.getByRole('switch', { name: '暂停计划 合成定时计划' }).click()
    await page.getByRole('switch', { name: '启用计划 合成定时计划' }).waitFor()
    assert.equal(scheduleWrites, 1)
    const planFilters = page.getByRole('group',{name:'筛选计划状态'})
    await planFilters.getByRole('button',{name:/已暂停/}).click()
    await page.getByRole('switch', { name: '启用计划 合成定时计划' }).waitFor()
    await planFilters.getByRole('button',{name:/全部/}).click()
    await page.getByRole('button', { name: '新建计划', exact: true }).click()
    const planDialog = page.getByRole('dialog', { name: '新建自动化计划' })
    await planDialog.waitFor()
    await page.getByLabel('每天执行时间', { exact: true }).click()
    const picker = page.locator('.ant-picker-dropdown:visible')
    await picker.waitFor()
    const box = await picker.boundingBox()
    assert.ok(box.x >= 0 && box.x + box.width <= width + 1, '时间浮层应处于视口内')
    await page.keyboard.press('Escape')
    await planDialog.getByRole('button', { name: '取消', exact: true }).click()
    await planDialog.waitFor({ state: 'hidden' })
    await noOverflow()
    await openFinder()
    await search.fill('业务账号')
    await search.press('Enter')
    await page.getByRole('heading', { name: '账号中心', exact: true }).waitFor()
    await noOverflow()
    await page.screenshot({ path: `${output}/${width}-accounts.png`, fullPage: true })
    if (width >= 992) await page.getByRole('button', { name: '打开 测试号码 1', exact: true }).click()
    else await page.getByRole('button').filter({ hasText: '138****0000' }).click()
    const accountDrawer = page.getByRole('dialog', { name: '账号详情', exact: true })
    await accountDrawer.waitFor()
    await accountDrawer.getByText('CK 维护', { exact: true }).nth(1).waitFor()
    assert.equal(await accountDrawer.getByRole('link', { name: '查看全部记录' }).getAttribute('href'), '/v2/tasks?accountId=fixture-0')
    assert.equal(historyAccounts.at(-1), accounts[0].id, '账号详情按稳定 ID 查询批次')
    await accountDrawer.getByRole('button', { name: '10086 预约回访', exact: true }).click()
    const callback = page.getByRole('dialog', { name: '10086 预约回访', exact: true })
    await callback.getByLabel('商城商品编码', { exact: true }).fill('123456')
    await callback.getByRole('button', { name: '关闭预约回访', exact: true }).click()
    await callback.waitFor({ state: 'hidden' })
    await accountDrawer.getByRole('button', { name: '关闭账号详情', exact: true }).click()
    await accountDrawer.waitFor({ state: 'hidden' })
    await navigateMenu('活动概览')
    await page.waitForURL(base + '/v2/benefits')
    await page.getByRole('heading', { name: '活动概览', exact: true }).waitFor()
    const catalog = page.locator('.catalog')
    for (const name of ['今日进度', '下次执行', '全球通同步']) {
      await catalog.getByRole('region', { name, exact: true }).waitFor()
    }
    assert.equal(await catalog.getByRole('link').count(), 1, '概览不重复渲染活动目录')
    assert.equal(await catalog.getByRole('link', { name: '全球通查询', exact: true }).getAttribute('href'), '/v2/benefits/global-telecom')
    assert.equal(await catalog.getByRole('button').count(), 4)
    for (const name of ['移动活动自动化', '执行签到', '同步权益', '刷新授权']) {
      await catalog.getByRole('button', { name, exact: true }).waitFor()
    }
    await noOverflow()
    await navigateMenu('日志与审计')
    await page.getByRole('heading', { name: '日志与审计', exact: true }).waitFor()
    await page.getByRole('cell').filter({ hasText: '合成用户' }).waitFor()
    await page.getByLabel('搜索日志', { exact: true }).fill('合成')
    await page.getByLabel('搜索日志', { exact: true }).press('Enter')
    await noOverflow()
    await page.screenshot({ path: `${output}/${width}-audit.png`, fullPage: true })
    await navigateMenu('工作概览')
    await showAccounts()
    await page.getByRole('button', { name: '选择全部', exact: true }).click()
    await page.getByRole('button', { name: '配置执行 (24)', exact: true }).click()
    await taskDialog.getByRole('button', { name: '创建并开始', exact: true }).click()
    await taskDialog.getByRole('alert').filter({ hasText: '模拟任务创建失败' }).waitFor()
    assert.match(await taskDialog.innerText(), /最终范围 24 个账号/, '失败后保留任务配置')
    failTaskSubmission = false
    await taskDialog.getByRole('button', { name: '创建并开始', exact: true }).click()
    await taskDialog.waitFor({ state: 'hidden' })
    await page.waitForURL(base + '/v2/tasks')
    await drawer.waitFor()
    assert.equal(taskSubmissions.length, 2)
    for (const submission of taskSubmissions) {
      assert.equal(submission.scopeType, 'selected_accounts')
      assert.deepEqual(submission.accountIds, accounts.map(account => account.id))
      assert.equal(submission.timezone, 'Asia/Shanghai')
    }
    await page.keyboard.press('Escape')
    await drawer.waitFor({ state: 'hidden' })
    await navigateMenu('自动化计划')
    await page.getByRole('button', { name: '新建计划', exact: true }).click()
    await planDialog.getByLabel('计划名称', { exact: true }).fill('合成新建计划')
    const createPlan = planDialog.getByRole('button', { name: '创建计划', exact: true })
    assert.ok(await createPlan.isDisabled(), '刷新并签到计划缺少必填配置时不可提交')
    await planDialog.getByLabel('SSPID', { exact: true }).fill('fixture-sspid')
    await createPlan.click()
    await planDialog.waitFor({ state: 'hidden' })
    await page.getByRole('cell').getByText('合成新建计划', { exact: true }).waitFor()
    assert.deepEqual(scheduleSubmissions, [{ name: '合成新建计划', times: ['09:00'], action: 'refresh_and_sign', sspid: 'fixture-sspid', enabled: true, timezone: 'Asia/Shanghai' }])
    await page.close()
  }
  assert.deepEqual(issues, [])
  console.log('管理员面板桌面及手机导航、任务提交/失败重试、账号范围、计划创建/开关、刷新及部分失败验证通过（模拟接口）')
} catch (error) {
  for (const context of browser.contexts()) for (const page of context.pages()) {
    await page.screenshot({ path: `${output}/failure-${page.viewportSize()?.width}.png`, fullPage: true })
    console.error(await page.locator('.ant-drawer').evaluateAll(nodes => nodes.map(node => ({ className: node.className, text: node.textContent?.slice(0, 100) }))))
  }
  throw error
} finally { await browser.close() }
