import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { chromium } from 'playwright'

// 只允许本机前端静态资源通过。业务接口全部由下方合成数据响应，不读入真实账号或会话。
const base = process.env.WORKSPACE_TEST_BASE || 'http://127.0.0.1:4187'
assert.match(base, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/)
const output = '/tmp/cmcc-panel-sixteen'
await fs.mkdir(output, { recursive: true })
const stamp = new Date().toISOString()
const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
const accounts = Array.from({ length: 16 }, (_, i) => ({
  id: 'fixture-' + i, phoneMasked: '138****' + String(i + 1).padStart(4, '0'),
  label: '合成账号 ' + (i + 1), hasCookie: true, updatedAt: stamp, cookieUpdatedAt: stamp,
}))
const phones = accounts.map(row => row.phoneMasked)
const numbers = accounts.map(({ id, phoneMasked }, i) => ({
  id, phoneMasked, health: 'valid', lingxi: 'valid', welfare: i >= 2 ? 'valid' : 'unconfirmed',
  recharge: 'unconfirmed', rechargeSession: 'pending',
  checkinToday: i < 14 ? 'signed' : i === 14 ? 'unsigned' : 'unknown',
  welfareToday: i >= 2 ? 'completed' : 'unknown', welfareSelected: true,
  sources: [{ id, kind: 'sms', revision: 1, health: 'valid', lingxi: 'valid', checkedAt: stamp }, { id: 'module-' + i, kind: 'module', moduleAccountId: id }],
}))
const items = accounts.map(({ id, phoneMasked }, i) => ({
  id: 'item-' + id, accountId: id, accountLabel: phoneMasked,
  status: i < 14 ? 'success' : 'failed', message: i < 14 ? '合成查询完成' : '合成查询超时',
}))
const common = { type: 'query_info', totalCount: 16, skippedCount: 0, scopeType: 'selected_accounts',
  source: 'manual', createdAt: stamp, updatedAt: stamp, startedAt: stamp, items: [] }
const tasks = [
  { ...common, id: 'batch-mixed', status: 'partial_success', completedCount: 16, successCount: 14, failedCount: 2, finishedAt: stamp },
  { ...common, id: 'batch-done', status: 'success', completedCount: 16, successCount: 16, failedCount: 0, finishedAt: stamp },
]
const schedules = ['08:00', '11:30'].map((time, i) => ({
  id: 'schedule-' + i, name: '合成日程 ' + (i + 1), action: 'query_info', enabled: i === 0, times: [time],
  timezone: 'Asia/Shanghai', createdAt: stamp, updatedAt: stamp,
}))
const availability = { total: 16, available: 16, activities: {
  'lingxi-welfare': { checkedToday: 14, unknown: 2 }, 'wechat-checkin': { confirmed: 13, wechatLogin: 3 },
} }
const checkin = {
  day, server_time: stamp,
  accounts: accounts.map(({ id, phoneMasked }, index) => ({
    id, phone_masked: phoneMasked, eligible: index < 15,
    today_state: index < 14 ? 'signed' : index === 14 ? 'unsigned' : 'unknown',
    month_count: index < 14 ? 18 : null, last_signin_at: index < 14 ? day + 'T08:00:01+08:00' : null,
    signin_enabled: index < 15, running: false,
    history: index < 14 ? [{ time: day + 'T08:00:01+08:00', state: 'signed', message: '签到成功' }] : [],
  })),
}
const campaign = {
  summary: { plans: [{ planId: 'plan-A', settings: { name: '合成口令计划', runDate: day, weekdays: [], enabled: true,
    startTime: '09:50:00.000', accountIds: numbers.map(row => row.id) } }] },
  notifications: { notificationsEnabled: true, notifications: [{ id: 'n1', title: '合成通知', state: 'submitted', updatedAt: stamp }] },
  runs: { runs: [{ id: 'r1', planId: 'plan-A', kind: 'campaign', title: '合成口令批次', state: 'completed',
    scheduledAt: stamp, accountCount: 16, successCount: 15 }] },
}
const payloads = {
  '/api/admin/me': { admin: { username: '合成测试' } },
  '/api/access-logs/page-view': {},
  '/api/accounts': { accounts },
  '/api/admin/activity-egress': { checkedAt: stamp, connections: [] },
  '/api/workspace/v1/activity-ledger': { plans: [], records: [], unavailable: [], page: 1, hasMore: false },
  '/api/tasks/batch-mixed': { task: { ...tasks[0], items } },
  '/api/tasks/schedules/list': { schedules },
}
const report = { source: '16 个合成账号，无外部业务调用', runs: [], errors: [] }
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
try {
  for (const width of [1440, 1024, 390, 320]) {
    const mobile = width < 768
    const reducedMotion = width === 320 || width === 1024 ? 'reduce' : 'no-preference'
    const page = await browser.newPage({ viewport: { width, height: mobile ? 760 : 960 }, hasTouch: mobile, reducedMotion, serviceWorkers: 'block' })
    page.setDefaultTimeout(9000)
    page.on('pageerror', error => report.errors.push([width, error.message]))
    let poolMode = 'full'
    let checkinReads = 0
    let checkinFailure = false
    const run = { width, reducedMotion, pages: [], checks: [] }
    report.runs.push(run)
    await page.context().route('**/*', async route => {
      const req = route.request()
      const { origin, pathname, searchParams } = new URL(req.url())
      if (origin === base && req.method() === 'GET') {
        if (!pathname.startsWith('/api/')) return route.continue()
        if (pathname === '/api/tasks/list' && searchParams.get('view') === 'overview') {
          const summary = { day, runningCount: 0, todayFinishedTasks: 61, todaySuccessfulItems: 947 }
          return route.fulfill({ json: { ok: true, data: { tasks, summary } } })
        }
        if (pathname === '/api/tasks/list' && searchParams.get('view') === 'history') {
          const matches = tasks.filter(task => task.id.includes(searchParams.get('q') || ''))
          const failed = matches.filter(task => task.failedCount)
          const visible = searchParams.get('status') === 'failed' ? failed : matches
          const history = {
            counts: { all: matches.length, failed: failed.length, active: 0, done: matches.length },
            completed: visible.reduce((sum, t) => sum + t.completedCount, 0),
            success: visible.reduce((sum, t) => sum + t.successCount, 0),
          }
          return route.fulfill({ json: { ok: true, data: { tasks: visible, history } } })
        }
        if (pathname === '/api/modules/cmcc-1/api/panel-agenda') {
          return route.fulfill({ json: { plans: [{ source: 'checkin', time: '08:00', enabled: true },
            { source: 'welfare', time: '09:00', enabled: true }], missing: [] } })
        }
        if (pathname === '/api/workspace/activities-app/recharge/api/plans') return route.fulfill({ json: { plans: [], configured: false } })
        const view = searchParams.get('view')
        if (pathname === '/api/workspace/v1/lingxi/campaign' && Object.hasOwn(campaign, view)) {
          if (view === 'runs') assert.equal(searchParams.get('day'), day)
          return route.fulfill({ json: { ok: true, data: campaign[view] } })
        }
        if (pathname === '/api/workspace/v1/number-pool') {
          if (poolMode === 'failure') return route.fulfill({ status: 503, json: { ok: false, message: '合成目录读取失败' } })
          return route.fulfill({ json: { ok: true, data: { day, numbers: poolMode === 'empty' ? [] : numbers } } })
        }
        if (pathname === '/api/modules/cmcc-1/api/accounts') return route.fulfill({ json: {
          accounts: accounts.map(a => ({ id: a.id, phone_masked: a.phoneMasked, status: 'active' })),
        } })
        if (pathname === '/api/modules/cmcc-1/api/activity-availability') return route.fulfill({ json: availability })
        if (pathname === '/api/modules/cmcc-1/api/activity-account-counts') return route.fulfill({ json: { total: 16, available: 16 } })
        if (pathname === '/api/modules/cmcc-1/api/checkin/summary') {
          checkinReads++
          if (checkinFailure) return route.fulfill({ status: 503, json: { error: '合成签到摘要读取失败' } })
          return route.fulfill({ json: checkin })
        }
        if (pathname === '/api/workspace/activities-app/integration/number-activities') return route.fulfill({ json: { actions: [] } })
      }
      if (origin === base && (req.method() === 'GET' || (req.method() === 'POST' && pathname === '/api/access-logs/page-view')) && Object.hasOwn(payloads, pathname)) {
        return route.fulfill({ json: { ok: true, data: payloads[pathname] } })
      }
      report.errors.push([width, '拦截非预期请求', req.method(), pathname])
      return route.abort()
    })
    const button = name => page.getByRole('button', { name, exact: true })
    const refresh = () => button('刷新面板').click()
    const check = async label => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), width + 'px 溢出 ' + label)
      assert.equal(await page.locator('.panel-topbar h1:visible').count(), 1)
      run.checks.push(label)
    }
    const menu = async (name, path, activity = false) => {
      if (mobile) await button('打开导航').click()
      const nav = page.locator(mobile ? '.ant-drawer' : '.panel-desktop-sidebar')
        .getByRole('navigation', { name: 'V2 管理导航' }).filter({ visible: true })
      if (activity) {
        const toggle = nav.getByRole('button', { name: '活动中心', exact: true })
        if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
        const directory = nav.getByRole('region', { name: '活动目录', exact: true })
        await directory.waitFor()
        const hrefs = await directory.getByRole('link').evaluateAll(links => links.map(link => link.getAttribute('href')))
        assert.equal(hrefs.length, 18, '活动概览、15 项活动、2 项管理工具')
        assert.equal(new Set(hrefs).size, 18, '各活动入口不应重复')
        assert.equal(await directory.getByRole('link', { name: '灵犀福利官', exact: true }).getAttribute('href'), '/v2/modules/lingxi-welfare')
        assert.equal(await directory.getByRole('link', { name: '活动计划与记录', exact: true }).getAttribute('href'), '/v2/workspace/activities')
        assert.equal(await directory.getByRole('link', { name: '活动平台设置', exact: true }).getAttribute('href'), '/v2/activities/platforms')
        if (path === '/v2/activities/checkin') {
          const search = directory.getByLabel('搜索活动或权益')
          await search.fill('福利官')
          assert.equal(await directory.getByRole('link').count(), 1)
          assert.equal(await directory.getByRole('link').getAttribute('href'), '/v2/modules/lingxi-welfare')
          await directory.getByRole('button', { name: '清空搜索' }).click()
          assert.equal(await directory.getByRole('link').count(), 18)
          await search.fill(name)
          assert.equal(await directory.getByRole('link').count(), 1)
          assert.equal(checkinReads, 0, '浏览目录与搜索活动时无需加载签到记录')
        }
        await directory.getByRole('link', { name, exact: true }).click()
        if (mobile) await nav.waitFor({ state: 'hidden' })
      } else await nav.getByRole('link', { name, exact: true }).click()
      await page.waitForURL(base + path)
      await page.locator('.panel-topbar h1').getByText(name, { exact: true }).or(page.locator('.panel-topbar h1').filter({ hasText: name })).first().waitFor()
      if (mobile) await page.locator('.ant-drawer-mask:visible').waitFor({ state: 'hidden' })
      run.pages.push(path)
    }

    const accountsToggle = page.locator('details.hub-details > summary')
    await page.goto(base + '/v2')
    const activity = page.getByRole('group', { name: '今日活动' })
    const cards = activity.getByRole('button')
    const pending = page.locator('.hub-person strong')
    await pending.first().waitFor()
    assert.deepEqual(await pending.allTextContents(), phones.slice(14))
    assert.equal(await page.locator('a.hub-person').first().getAttribute('href'), '/v2/modules/accounts?number=fixture-14')
    await cards.nth(1).click()
    assert.deepEqual(await pending.allTextContents(), phones.slice(0, 2), '完成总数相同，两个活动的待处理号码不同')
    await cards.nth(2).click()
    await page.getByText('合成口令批次', { exact: true }).waitFor()
    assert.equal(await page.locator('.hub-person').getAttribute('href'), '/v2/workspace/commands?tab=records&planId=plan-A')
    assert.deepEqual(await activity.locator('strong').allTextContents(), ['14 / 16', '14 / 16', '15 / 16'])
    await cards.first().click()
    await page.getByText('合成通知', { exact: true }).waitFor()
    await page.getByText('平台已受理', { exact: true }).waitFor()
    await page.getByText('今日已结束 61 批', { exact: true }).waitFor()
    assert.equal(await page.locator('.desk-task-meta b').innerText(), '947')
    await check('首页分开核对三种活动、精准关联号码与计划，任务统计独立于最近批次')
    await accountsToggle.waitFor()
    assert.equal(await page.locator('details.hub-details').evaluate(node => node.open), false)
    await accountsToggle.click()
    await button('查看账号 ' + phones[0]).waitFor()
    await page.getByText('活动授权 16 / 16 可用', { exact: true }).waitFor()
    assert.deepEqual((await page.locator('.desk-metrics strong').allTextContents()).slice(0, 3), ['16', '16', '0'])
    const rendered = []
    for (let i = 0; i < 3; i++) {
      await button('查看账号 ' + phones[i * 7]).waitFor()
      rendered.push(...await page.locator('.desk-account-row button strong').allTextContents())
      if (i < 2) await page.locator('.desk-accounts .ant-pagination-next').click()
    }
    assert.deepEqual(rendered, phones)
    await button('选择全部').click()
    await button('配置执行 (16)').waitFor()
    await page.getByLabel('搜索业务账号').fill('0016')
    await page.getByText('已选范围含 15 个', { exact: false }).waitFor()
    await button('仅保留筛选内已选账号').click()
    await button('配置执行 (1)').waitFor()
    await check('工作概览 16 条跨页无重复、全选与缩小范围')

    await menu('账号中心', '/v2/modules/accounts')
    const pool = page.getByRole('region', { name: '号码状态与活动' })
    await pool.getByText(phones[15]).waitFor()
    assert.deepEqual(await pool.locator('article strong').allTextContents(), phones)
    assert.equal(await pool.locator('article').filter({ hasText: 'App 有效' }).count(), 16)
    assert.equal(await pool.getByRole('link', { name: '福利官 待确认' }).count(), 2)
    assert.equal(await pool.getByRole('link', { name: '福利官 已完成' }).count(), 14)
    assert.equal(await pool.getByRole('link', { name: '签到有礼 已签到' }).count(), 14)
    assert.equal(await pool.getByRole('link', { name: '灵犀口令 有效' }).count(), 16)
    assert.equal(await pool.getByRole('link', { name: '周三充值日 待预热验证' }).count(), 16)
    assert.equal(await pool.getByRole('link', { name: '签到有礼 未签到' }).getAttribute('href'), '/v2/activities/checkin?account=fixture-14')
    assert.equal(await pool.getByRole('button', { name: '导入 HAR 抓包' }).count(), 1)
    await check('16 个号码各一行，App 有效与活动授权、完成状态分别显示')
    const lookup = pool.getByLabel('查找号码')
    await lookup.fill('0016')
    poolMode = 'failure'
    await refresh()
    await page.locator('.ant-message').getByText(/已保留上次读取/).waitFor()
    assert.equal(await lookup.inputValue(), '0016')
    assert.deepEqual(await pool.locator('article strong').allTextContents(), [phones[15]])
    poolMode = 'empty'
    await refresh()
    await pool.getByText('暂无已接入号码').waitFor()
    assert.equal(await pool.locator('article').count(), 0)
    poolMode = 'full'
    await lookup.fill('')
    await refresh()
    await pool.getByText(phones[15]).waitFor()
    assert.equal(await pool.locator('article').count(), 16)
    assert.equal(await pool.getByRole('alert').count(), 0)
    await check('503 保留上次数据与筛选、成功空态、恢复 16 条')

    await menu('执行记录', '/v2/tasks')
    const taskFilters = page.getByRole('group', { name: '筛选任务状态' })
    await taskFilters.getByRole('button', { name: /含失败/ }).click()
    await page.getByText('已完成 16 个账号项 · 成功率 88%').waitFor()
    await button('查看详情').click()
    const drawer = page.getByRole('dialog', { name: '任务详情' })
    await drawer.getByText(phones[15]).waitFor()
    assert.deepEqual(await drawer.getByText(/^138\*{4}\d{4}$/).allTextContents(), phones)
    assert.equal(await drawer.getByText('合成查询超时').count(), 2)
    await button('关闭任务详情').click()
    await drawer.waitFor({ state: 'hidden' })
    const taskSearch = page.getByLabel('搜索任务名称或编号')
    await taskSearch.fill('batch-done')
    await page.getByText('没有符合条件的任务').waitFor()
    await taskFilters.getByRole('button', { name: /全部/ }).click()
    await page.getByText('已完成 16 个账号项 · 成功率 100%').waitFor()
    await check('任务筛选、16 项明细、部分失败、空结果与恢复')

    await menu('自动化计划', '/v2/automations')
    await page.getByRole('switch', { name: '暂停计划 合成日程 1' }).waitFor()
    const planFilters = page.getByRole('group', { name: '筛选计划状态' })
    await planFilters.getByRole('button', { name: /已暂停/ }).click()
    assert.equal(await page.getByRole('switch').count(), 1)
    await page.getByLabel('搜索计划、任务或时间').fill('08:00')
    await page.getByText('没有符合条件的计划').waitFor()
    await planFilters.getByRole('button', { name: /已启用/ }).click()
    await page.getByRole('switch', { name: '暂停计划 合成日程 1' }).waitFor()
    await check('计划按启停状态与时间联合筛选')

    await menu('活动概览', '/v2/benefits', true)
    const catalog = page.locator('.catalog')
    await catalog.getByRole('region', { name: '全球通同步' }).getByText(/业务账号 16 个/).waitFor()
    const daily = catalog.getByRole('region', { name: '今日进度' })
    const agenda = catalog.getByRole('region', { name: '下次执行' })
    for (const [name, time] of [['签到有礼', '08:00'], ['灵犀福利官', '09:00']]) {
      await daily.getByRole('group', { name, exact: true }).getByText('今日完成 14 / 16', { exact: true }).waitFor()
      await agenda.getByRole('listitem').filter({ hasText: name }).locator('time').filter({ hasText: time }).waitFor()
    }
    await check('侧栏 15 项活动和 2 项工具，概览显示业务账号、签到和福利官进度及下次执行时间')

    await menu('签到有礼', '/v2/activities/checkin', true)
    const summary = page.getByRole('region', { name: '号码签到记录' })
    await summary.getByText(phones[15], { exact: true }).waitFor()
    assert.deepEqual(await summary.getByText(/^138\*{4}\d{4}$/).allTextContents(), phones, '未确认账号也保留在签到目录')
    assert.equal(await page.locator('.panel-page iframe').count(), 0)
    assert.equal(checkinReads, 1, '查看签到记录只读取一次本地摘要')
    const filters = summary.getByRole('group', { name: '筛选签到状态' })
    assert.deepEqual(await filters.locator('strong').allTextContents(), ['16', '14', '1', '1'])
    assert.equal(await summary.getByRole('button', { name: /一键签到/ }).count(), 1)
    assert.equal(await summary.getByRole('button', { name: /签到日志/ }).count(), 16)
    await button(phones[0] + ' 签到日志').click()
    await summary.locator('.checkin-log').getByText(day + ' 08:00:01').waitFor()
    await summary.locator('.checkin-log').getByText('签到成功').waitFor()
    await button(phones[15] + ' 签到日志').click()
    assert.equal(await summary.locator('.checkin-log').count(), 1)
    await summary.getByText('暂无签到日志').waitFor()
    assert.equal(await summary.getByRole('link', { name: '检查授权' }).getAttribute('href'), '/v2/modules/accounts')
    await check('签到 16 条，已签 14 条、未签和待确认各 1 条，逐号日志与授权入口')
    await filters.getByRole('button', { name: /未签到/ }).click()
    await summary.getByLabel('搜索号码尾号').fill('0015')
    assert.deepEqual(await summary.getByText(/^138\*{4}\d{4}$/).allTextContents(), [phones[14]])
    const sign = button(phones[14] + ' 一键签到')
    assert.ok(await sign.isEnabled())
    checkinFailure = true
    await refresh()
    await page.locator('.ant-message').getByText(/刷新失败，当前显示上次记录/).waitFor()
    assert.ok(await sign.isDisabled(), '状态读取失败时禁止签到')
    assert.equal(await summary.getByLabel('搜索号码尾号').inputValue(), '0015')
    checkinFailure = false
    await summary.getByRole('button', { name: '重试' }).click()
    await summary.getByRole('button', { name: '重试' }).waitFor({ state: 'hidden' })
    assert.ok(await sign.isEnabled())
    await check('按签到状态和尾号筛选，失联保留数据、禁用操作，重试后恢复')

    await menu('工作概览', '/v2')
    await accountsToggle.click()
    await button('查看账号 ' + phones[0]).waitFor()
    assert.ok(await button('配置执行 (0)').isDisabled())
    assert.equal(await page.getByLabel('搜索业务账号').inputValue(), '')
    await check('跨菜单返回保留账号数据，清除上次临时选择')
    console.log(width + 'px，' + run.checks.length + ' 组检查通过')
    await page.close()
  }
  assert.deepEqual(report.errors, [])
} finally {
  await browser.close()
  await fs.writeFile(output + '/report.json', JSON.stringify(report, null, 2))
}
console.log('16 条合成账号管理界面验收通过，报告 ' + output + '/report.json')
