import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { chromium } from 'playwright'

// 所有 API、账号和回复均为合成数据；不向运营商发请求。
const base = process.env.WORKSPACE_TEST_BASE || 'http://127.0.0.1:4187'
const output = '/tmp/workspace-ui-check'
await fs.mkdir(output, { recursive: true })
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const bill = '您好，**本月账单**总计 **123.45** 元。\n1.<b>套餐费用 23.45 元</b>，包括：\n&#x20; ●服务一 10.00 元\n ●服务二 13.45 元\n\n---\n# 明日活动推荐\n明天记得来看看。<br>欢迎咨询。\n\n| 项目 | 金额 |\n| --- | --- |\n| 套餐 | 23.45 |\n\n<script>window.__injected=1</script><img src="https://evil.invalid/track" onerror="window.__injected=2"><b onclick="window.__injected=3">安全文字</b>'
const cards = [{ kind: 'comparison', title: '月度数据对比', items: [{ label: '上月', value: '100.00' }, { label: '本月', value: '123.45' }] }, { kind: 'suggestion', title: '查询账单详情' }]
const account = (id, phoneMasked, credentialKind = 'mobile_cache') => ({ id, phoneMasked, source: credentialKind === 'sms' ? 'sms' : 'snapshot', credentialKind, state: 'ready', updatedAt: '2026-11-18T13:00:00Z' })
const issues = []
try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: 'reduce' })
    page.on('pageerror', error => issues.push(error.message))
    await page.clock.setFixedTime(new Date('2026-12-09T04:00:00Z'))
    page.setDefaultTimeout(7000)
    const accounts = [account('one', '138****0001'), account('two', '138****0002', 'sms'), account('three','138****0003')]
    const conversations = [{ id: 'conversation-one', accountId: 'one', updatedAt: '2026-11-18T13:00:00Z' }]
    await page.route('**/api/workspace/activities-app/**', async route => {
      const path = new URL(route.request().url()).pathname
      const data = path.endsWith('/number-activities') ? {actions:[]} : path.endsWith('/status') ? { revision: '2525b0ff49d1', background: false, accounts: [] }
        : path.endsWith('/logs') ? { logs: Array.from({ length: 20 }, (_, id) => ({ id: `log-${id}`, method: 'GET', path: '/api/member-benefits/' + 'fixture-account-'.repeat(12) + '/status', startedAt: 1795446600, finishedAt: 1795446601, httpStatus: 200, message: '请求已返回', code: '' })) } : { accounts: [] }
      return route.fulfill({ json: data })
    })
    let messages = [{ id: 'history', conversationId: 'conversation-one', input: '查询本月账单', output: bill, state: 'completed', createdAt: '2026-11-18T13:00:00Z', cards, cardCount: 3 }]
    const tasks = [], taskPosts = []
    let testAllPosts = 0
    const campaign = { settings: { enabled: true, accountIds: ['one', 'two'], weekdays: [2, 4], startTime: '10:00:00.000', endTime: '10:00:05.000', reminderTime: '09:50:00.000', burstCount: 10 }, phrase: { date: '2026-11-24', message: '已保存口令' }, serverTime: '2026-11-24T09:30:12+08:00', tasks: [], runs: [], notifications: [], notificationsEnabled: true }

    let failTaskAccount = 'two'
    let failHistory = false, streamFinished = false
    await page.exposeFunction('__workspaceFixtureFinished', () => {
      streamFinished = true
      messages.push({ id: 'new-message', conversationId: 'conversation-one', input: '测试普通问候', output: '流式**格式**回复\n\n# 任务说明\n已完成展示。', cards, cardCount: 2, state: 'completed', createdAt: '2026-11-18T13:01:00Z' })
    })
    await page.addInitScript(({ streamCards }) => {
      const original = window.fetch.bind(window)
      window.fetch = async (input, init) => {
        if (typeof input === 'string' && input.endsWith('/lingxi/conversations/conversation-one/messages') && init?.method === 'POST') {
          const events = [{ type: 'delta', text: '临时前导内容' }, { type: 'clear' }, { type: 'delta', text: '流式**格' }, { type: 'delta', text: '式**回复\n\n# 任务说明\n' }, ...streamCards.map(card => ({ type: 'card', card })), { type: 'delta', text: '已完成展示。' }, { type: 'done', state: 'completed' }]
          const encoder = new TextEncoder()
          const body = new ReadableStream({ async start(controller) {
            for (let i = 0; i < events.length; i++) {
              if (i === events.length - 1) await window.__workspaceFixtureFinished()
              const bytes = encoder.encode('data: ' + JSON.stringify(events[i]) + '\n\n')
              // 刻意切开 UTF-8 和 SSE 边界，验证真实浏览器增量解码。
              const boundary = Math.min(35, bytes.length - 1)
              controller.enqueue(bytes.slice(0, boundary)); controller.enqueue(bytes.slice(boundary))
              await new Promise(resolve => setTimeout(resolve, 180))
            }
            controller.close()
          } })
          return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
        }
        return original(input, init)
      }
    }, { streamCards: cards })
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url())
      if (url.origin !== base) { issues.push('Unexpected external request: ' + url.origin); return route.abort() }
      if (!url.pathname.startsWith('/api/')) return route.continue()
      if (url.pathname.startsWith('/api/workspace/activities-app/')) return route.fallback()
      if (url.pathname === '/api/admin/me') return route.fulfill({ json: { ok: true, data: { admin: { username: '界面测试' } } } })
      if (url.pathname === '/api/access-logs/page-view') return route.fulfill({ json: { ok: true, data: {} } })
      assert.ok(url.pathname.startsWith('/api/workspace/v1/'), 'Unexpected API: ' + url.pathname)
      assert.equal(req.headers()['x-workspace-client'], '1')
      const path = url.pathname.replace('/api/workspace/v1', '')
      let data
      if (path === '/activity-ledger') data = { plans: [], records: [], unavailable: [], page: 1 }
      else if (path === '/lingxi/campaign') data = campaign
      else if (path === '/lingxi/campaign/test-all') {
        testAllPosts++
        assert.deepEqual(req.postDataJSON(), {planId:'weekly',phraseDate:'2026-11-24'}, '测试时间由服务端决定')
        campaign.tasks.push({ id: 'test-one', accountId: 'one', isTest: true, state: 'scheduled', burstCount: 1, completedCount: 0 })
        data = { accountIds: ['one', 'two'], scheduledAt: '2026-11-24T09:31:00+08:00', triggerAt: '2026-11-24T09:31:00+08:00' }
      }
      else if (path === '/status') data = { enabled: true, available: true, canManageCommands: true, capabilities: ['mobile_har', 'readonly_cards'] }
      else if (path === '/number-pool') data = { numbers: accounts.map(a => ({...a,health:'unconfirmed',sources:[{...a,kind:a.credentialKind}]})) }
      else if (path === '/accounts') data = { accounts }
      else if (path === '/candidate-accounts') data = { accounts: [] }
      else if (path === '/lingxi/tasks' && req.method() === 'GET') data = { tasks }
      else if (path === '/lingxi/tasks' && req.method() === 'POST') {
        const task = req.postDataJSON()
        taskPosts.push(task)
        assert.equal(task.message, '灵犀福利官（合成测试）')
        assert.equal(task.runAt, '2026-12-01T04:34:56.100Z')
        assert.equal(task.sendWindowSeconds, 5)
        assert.equal(task.maxAttempts, 3)
        if (task.accountId === failTaskAccount) return route.fulfill({ status: 503, json: { ok: false, message: '模拟该账号保存失败' } })
        const saved = { ...task, id: 'task-' + task.accountId, state: 'completed', dueAt: null, lastScheduledAt: task.runAt, completedCount: 1, remaining: 0, preparationState: 'ready', preparedAt: '2026-12-01T04:32:56Z', lastSentAt: '2026-12-01T04:34:56.120Z', lastFinishedAt: '2026-12-01T04:34:57Z', attemptCount: 1, lastReply: '**合成回复**，任务状态请以官方结果为准。' }
        if (!tasks.some(previous => previous.id === saved.id)) tasks.push(saved)
        data = { task: saved }
      }
      else if (path === '/lingxi/conversations') data = { conversations }
      else if (path.endsWith('/messages') && req.method() === 'GET') {
        if (failHistory) return route.fulfill({ status: 502, json: { ok: false, message: '模拟历史刷新失败' } })
        data = { messages }
      } else assert.fail('Unexpected workspace API: ' + path)
      return route.fulfill({ json: { ok: true, data } })
    })
    const navigate = path => page.goto(base + path)
    const noOverflow = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `页面不能横向溢出：${width}`)
    await navigate('/v2/workspace')
    await page.getByRole('button',{name:'搜索能力',exact:true}).filter({ visible:true }).click()
    const finder = page.getByRole('dialog',{name:'搜索能力'})
    await finder.getByLabel('搜索页面或活动').fill('活动计划')
    await finder.getByRole('link',{name:'活动计划与记录'}).click()
    await page.getByRole('region', { name: '活动计划与记录', exact: true }).waitFor()
    const activityLogs = page.getByRole('region', { name: '最近活动接口记录' })
    await activityLogs.waitFor()
    assert.ok((await activityLogs.boundingBox()).height <= 385, '最近记录必须在限定高度内滚动')
    assert.ok((await activityLogs.locator('tbody tr').first().boundingBox()).height < 200, '长接口路径不能被挤成逐字竖排')
    await noOverflow()
    await page.screenshot({ path: `${output}/${width}-activities.png`, fullPage: true })
    // 统一入口的 HAR 预览、导入、失败重试与账号定位由 har-batch-browser 和 panel-directory-browser 覆盖。
    await navigate('/v2/workspace/lingxi?account=one&conversation=conversation-one')
    const rich = page.locator('[data-workspace-rich-text]')
    await rich.locator('table').waitFor()
    assert.equal(await rich.locator('strong').first().innerText(), '本月账单')
    assert.equal(await rich.locator('ol').count(), 1)
    assert.equal(await rich.locator('ul').count(), 1)
    assert.equal(await rich.locator('script,img,iframe,[onclick],[onerror]').count(), 0)
    assert.equal(await page.evaluate(() => window.__injected), undefined)
    await page.getByText('相关问题（1）', { exact: true }).click()
    await page.getByText('查询账单详情', { exact: true }).waitFor()
    await page.getByText('另有 1 项官方交互内容', { exact: false }).waitFor()
    await noOverflow()
    await page.getByLabel('对话内容', { exact: true }).evaluate(node => { node.scrollTop = 0 })
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.screenshot({ path: `${output}/${width}-history.png`, fullPage: true })
    if (width >= 1024) {
      await page.evaluate(() => window.scrollTo(0,0))
      const composer = await page.getByLabel('对话消息').boundingBox()
      assert.ok(composer.y + composer.height <= 900, '电脑首屏须可见消息编辑区')
    }
    await page.getByLabel('对话消息').fill('测试普通问候')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await page.getByRole('button', { name: '停止接收', exact: true }).waitFor()
    await rich.filter({ hasText: '流式' }).waitFor()
    assert.equal(await page.getByLabel('工作台账号', { exact: true }).isDisabled(), true)
    const transcript = page.getByLabel('对话内容', { exact: true })
    await transcript.evaluate(node => { node.scrollTop = 0; node.dispatchEvent(new Event('scroll', { bubbles: true })) })
    await rich.filter({ hasText: '任务说明' }).waitFor()
    assert.ok(await transcript.evaluate(node => node.scrollTop < 5), '上翻历史后不能强制跳到底部')
    await transcript.evaluate(node => { node.scrollTop = node.scrollHeight; node.dispatchEvent(new Event('scroll', { bubbles: true })) })
    await page.getByRole('button', { name: '发送', exact: true }).waitFor()
    assert.equal(streamFinished, true)
    await rich.filter({ hasText: '已完成展示' }).waitFor()
    assert.equal(await rich.filter({ hasText: '已完成展示' }).count(), 1, '流式结束后不能重复显示')
    assert.equal(await rich.filter({ hasText: '已完成展示' }).locator('strong').innerText(), '格式')
    assert.equal(await rich.filter({ hasText: '临时前导内容' }).count(), 0, '官方 clear 事件清除临时文字')
    assert.ok(await page.getByLabel('对话内容', { exact: true }).evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight < 5), '发送后跟随最新回复')
    await noOverflow()
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.screenshot({ path: `${output}/${width}-stream-complete.png`, fullPage: true })
    failHistory = true
    await page.getByRole('button', { name: '刷新面板', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: '模拟历史刷新失败' }).waitFor()
    assert.equal(await rich.filter({ hasText: '已完成展示' }).count(), 1, '刷新失败保留成功内容')
    failHistory = false
    await page.getByLabel('对话消息').fill('仅属于第一个账号的草稿')
    await page.getByLabel('工作台账号', { exact: true }).selectOption('two')
    assert.equal(await page.getByLabel('对话消息').inputValue(), '')
    assert.equal(await rich.count(), 0, '切换账号清除旧回复')
    await page.getByLabel('工作台账号', { exact: true }).selectOption('one')
    assert.equal(await page.getByLabel('对话消息').inputValue(), '仅属于第一个账号的草稿')
    if (width < 1024) await page.getByRole('button',{name:'切换会话',exact:true}).click()
    await page.getByRole('button', { name: /对话 on-one/ }).click()
    await rich.filter({ hasText: '已完成展示' }).waitFor()
    await page.reload()
    await rich.filter({ hasText: '已完成展示' }).waitFor()
    await noOverflow()
    await navigate('/v2/workspace/lingxi/tasks')
    await page.getByRole('heading', { name: '新建批量发送计划' }).waitFor()
    await page.getByRole('button', { name: '全选账号', exact: true }).click()
    await page.getByLabel('发送口令', { exact: true }).fill('灵犀福利官（合成测试）')
    const timeTrigger = page.getByRole('button', { name: '首次发送时间', exact: true })
    await timeTrigger.click()
    const datePicker = page.getByRole('dialog', { name: '首次发送时间', exact: true })
    await datePicker.getByLabel('日期', { exact: true }).click()
    await page.locator('.ant-picker-dropdown:visible').getByTitle('2026-12-01', { exact: true }).click()
    await datePicker.getByLabel('小时', { exact: true }).click()
    await page.locator('.ant-select-dropdown:visible').getByTitle('12', { exact: true }).click()
    await datePicker.getByLabel('分钟', { exact: true }).click()
    await page.locator('.ant-select-dropdown:visible').getByTitle('34', { exact: true }).click()
    await datePicker.getByLabel('秒', { exact: true }).click()
    await page.locator('.ant-select-dropdown:visible').getByTitle('56', { exact: true }).click()
    await datePicker.getByLabel('毫秒', { exact: true }).fill('100')
    await datePicker.getByRole('button', { name: '确定', exact: true }).click()
    assert.equal(await timeTrigger.textContent(), '2026-12-01 12:34:56.100')
    await page.getByLabel('允许发送延迟', { exact: true }).fill('5')
    await page.getByRole('button', { name: '为 3 个账号保存计划', exact: true }).click()
    await page.getByRole('status').filter({ hasText: '已保存 2 个账号的计划，1 个未保存' }).waitFor()
    await page.getByRole('alert').filter({ hasText: '138****0002：模拟该账号保存失败' }).waitFor()
    assert.equal(await page.getByRole('checkbox', { checked: true }).count(), 1)
    assert.equal(taskPosts.length, 3)
    await noOverflow()
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.screenshot({ path: `${output}/${width}-tasks-partial.png`, fullPage: true })
    failTaskAccount = ''
    await page.getByRole('button', { name: '为 1 个账号保存计划', exact: true }).click()
    await page.getByRole('status').filter({ hasText: '已保存 1 个账号的计划' }).waitFor()
    assert.equal(taskPosts.length, 4, '部分成功后仅重试未保存账号')
    assert.equal(tasks.length, 3)
    await page.getByText('查看最近回复', { exact: true }).first().click()
    await page.locator('[data-workspace-rich-text]').filter({ hasText: '合成回复' }).first().waitFor()
    await page.getByLabel('发送口令', { exact: true }).fill('保留的草稿')
    await page.getByRole('button', { name: '刷新面板', exact: true }).click()
    assert.equal(await page.getByLabel('发送口令', { exact: true }).inputValue(), '保留的草稿')
    await noOverflow()
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.screenshot({ path: `${output}/${width}-tasks-complete.png`, fullPage: true })
    await page.reload()
    await page.getByText('查看最近回复', { exact: true }).first().waitFor()
    assert.equal(await page.getByText('查看最近回复', { exact: true }).count(), 3)
    await navigate('/v2/workspace/commands')
    await page.getByRole('heading', { name: '灵犀口令', exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '一键测试开始时间', exact: true }).count(), 0)
    assert.equal(await page.getByRole('button', { name: '一键测试结束时间', exact: true }).count(), 0)
    await page.getByText('一键测试在下一分钟整分按原名单每号发送一次', { exact: false }).waitFor()
    const testAll = page.getByRole('button', { name: '一键测试 默认计划', exact: true })
    await testAll.click()
    await page.getByRole('status').filter({ hasText: '09:31:00' }).waitFor()
    assert.equal(testAllPosts, 1)
    assert.equal(await testAll.isDisabled(), true, '进行中的测试阻止重复点击')
    await noOverflow()
    await page.screenshot({ path: `${output}/${width}-commands.png`, fullPage: true })
    await page.reload()
    await page.getByRole('heading', { name: '灵犀口令', exact: true }).waitFor()
    assert.equal(await testAll.isDisabled(), true)
    await page.close()
  }
  const publicPage = await browser.newPage({ viewport: { width: 390, height: 900 } })
  let publicAllowed = true
  await publicPage.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== base) { issues.push('Unexpected external request: ' + url.origin); return route.abort() }
    if (url.pathname === '/api/admin/me') return route.fulfill({ status: 401, json: { ok: false } })
    if (url.pathname === '/api/access-logs/page-view') return route.fulfill({ json: { ok: true } })
    if (url.pathname === '/api/workspace/v1/accounts') return route.fulfill({ json: { ok: true, data: { accounts: [] } } })
    if (url.pathname.startsWith('/api/workspace/activities-app/public/fixture-public-link/integration/')) {
      const data = url.pathname.endsWith('/status') ? { revision: '2525b0ff49d1', background: false, accounts: [] } : { logs: [] }
      return route.fulfill({ json: data })
    }
    if (url.pathname === '/api/workspace/v1/status') {
      assert.equal(url.searchParams.get('publicLinkId'), 'fixture-public-link')
      return publicAllowed
        ? route.fulfill({ json: { ok: true, data: { enabled: true, available: false, canManageCommands: true } } })
        : route.fulfill({ status: 401, json: { ok: false } })
    }
    if (url.pathname.startsWith('/api/')) { issues.push('Unexpected API: ' + url.pathname); return route.abort() }
    return route.continue()
  })
  await publicPage.goto(base + '/v2/workspace/activities?publicLinkId=fixture-public-link')
  await publicPage.getByRole('heading', { name: '活动与查询', exact: true }).waitFor()
  assert.equal(await publicPage.getByRole('link', { name: '全球通星动日' }).getAttribute('href'), '/api/workspace/activities-app/public/fixture-public-link/star-day')
  publicAllowed = false
  await publicPage.reload()
  await publicPage.getByRole('heading', { name: '没有移动工作台入口权限' }).waitFor()
  assert.equal(await publicPage.getByRole('heading', { name: '活动与查询', exact: true }).count(), 0)
  await publicPage.close()
  assert.deepEqual(issues, [])
  console.log('工作台桌面、390/320 窄屏：活动目录与访问权限、历史和真实增量解码、账号切换、刷新、安全渲染和秒级批量计划/部分失败重试验证通过')
  console.log('脱敏合成截图：' + output)
} finally { await browser.close() }
