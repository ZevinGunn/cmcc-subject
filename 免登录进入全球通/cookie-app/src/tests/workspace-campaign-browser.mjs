import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { chromium } from 'playwright'

const base = process.env.WORKSPACE_TEST_BASE || 'http://127.0.0.1:4187'
const output = '/tmp/workspace-campaign-ui'
await fs.mkdir(output, { recursive: true })
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const issues = []
try {
  for (const width of [1440, 1024, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: 'reduce', hasTouch: width < 768 })
    page.on('pageerror', error => issues.push(error.message))
    const accounts = Array.from({ length: 20 }, (_, index) => ({ id: `fixture-${index}`, phoneMasked: `138****${String(index).padStart(4, '0')}`, state: 'ready', credentialKind: 'mobile_cache' }))
    const pendingApp = new Set(accounts.slice(0,15).map(a => a.id))
    const rechecked = []
    let holdPool, poolReads = 0, accountReads = 0
    for (const a of accounts) a.revision = 7
    accounts[1].credentialKind = 'sms'
    accounts[16].credentialKind = 'sms'
    const settings = { enabled: true, accountIds: accounts.map(account => account.id), weekdays: [2, 4], startTime: '10:00:00.000', endTime: '10:00:05.000', burstCount: 10 }
    const snapshot = { settings, phrase: { date: '2026-11-19', message: '' }, serverTime: '2026-11-19T09:48:00+08:00', tasks: [], runs: [], notifications: [], notificationsEnabled: true }
    let secondary
    let timingFixtures = [
      { planId:'future', settings:{...settings,name:'未来计划',runDate:'2026-11-21',enabled:false},phrase:snapshot.phrase },
      { planId:'later', settings:{...settings,name:'后续计划',runDate:'2026-11-20'},phrase:snapshot.phrase },
      { planId:'disabled-soon', settings:{...settings,name:'停用近时计划',runDate:'2026-11-19',startTime:'09:55:00.000',endTime:'09:55:05.000',enabled:false},phrase:snapshot.phrase },
      { planId:'soon', settings:{...settings,name:'即将计划',runDate:'2026-11-19',startTime:'09:58:00.000',endTime:'09:58:05.000'},phrase:snapshot.phrase },
      { planId:'ended', settings:{...settings,name:'历史计划',runDate:'2026-11-18'},phrase:snapshot.phrase },
    ]
    const plans = () => [{planId:'weekly',settings:snapshot.settings,phrase:snapshot.phrase}, ...(secondary ? [secondary] : []), ...timingFixtures]
    let fail = false, failPhrase = false, failQuery = false, failToggle = false, toggleCount = 0, saveCount = 0, testCount = 0, testAllCount = 0, queryCount = 0, notifyCount = 0
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url())
      if (url.origin !== base) return route.abort()
      if (!url.pathname.startsWith('/api/')) return route.continue()
      if (url.pathname === '/api/admin/me') return route.fulfill({ json: { ok: true, data: { admin: { username: '界面测试' } } } })
      if (url.pathname === '/api/access-logs/page-view') return route.fulfill({ json: { ok: true, data: {} } })
      const path = url.pathname.replace('/api/workspace/v1', '')
      assert.equal(req.headers()['x-workspace-client'], '1')
      let data
      if (path === '/status') data = { enabled: true, available: true, canManageCommands: true }
      else if (path === '/accounts') { accountReads++; data = { accounts } }
      else if (path === '/lingxi/campaign/accounts') {
        assert.equal(req.method(), 'GET')
        poolReads++
        data = { checkedAt: snapshot.serverTime, numbers: accounts.map((a, i) => ({
          phoneMasked: a.phoneMasked, sources: [{
            id:a.id, credentialKind:a.credentialKind, revision:a.revision,
            appCheckUntil: i === 15 ? '2026-11-20T12:55:00+08:00' : null,
            lingxiCheckUntil: i === 15 ? '2026-11-20T12:56:00+08:00' : null,
            eligible: !pendingApp.has(a.id) && i < 16,
            canVerify: pendingApp.has(a.id),
            reason: pendingApp.has(a.id) ? 'App 登录状态待确认' : i < 16 ? null : '灵犀授权未通过',
          }],
        })) }
        if (holdPool) { const wait = holdPool; holdPool = null; await wait }
      }
      else if (path.startsWith('/accounts/') && path.endsWith('/refresh')) {
        const id = path.split('/')[2]
        assert.equal(req.method(), 'POST')
        assert.deepEqual(req.postDataJSON(), {verifyMobileSession: true, revision:7})
        assert.ok(pendingApp.delete(id), '只能核验一次原选的待确认缓存')
        rechecked.push(id)
        data = { account:accounts.find(a => a.id === id), verification:{ok:true,appOk:true} }
      }
      else if (path === '/candidate-accounts') data = { accounts: [] }
      else if (path === '/lingxi/conversations') data = { conversations: [] }
      else if (path === '/lingxi/tasks' && req.method() === 'POST') {
        const task = req.postDataJSON()
        assert.equal(task.runAt, '2026-12-01T04:34:56.100Z')
        assert.equal(task.message, '合成定时口令')
        data = { task: { id: 'fixture-scheduled-task' } }
      } else if (path === '/lingxi/tasks') data = { tasks: [] }
      else if (path === '/lingxi/campaign' && req.method() === 'GET') {
        if (fail) return route.fulfill({ status: 503, json: { ok: false, message: '合成刷新失败' } })
        data = {...snapshot,plans:plans()}
      } else if (path === '/lingxi/campaign/enabled') {
        const body = req.postDataJSON()
        assert.equal(body.planId,'weekly')
        assert.equal(typeof body.enabled,'boolean')
        if (failToggle) return route.fulfill({status:409,json:{ok:false,message:'合成计划开关保存失败'}})
        await new Promise(resolve => setTimeout(resolve,150))
        toggleCount++
        snapshot.settings = {...snapshot.settings,enabled:body.enabled}
        data = {...snapshot,plans:plans()}
      } else if (path === '/lingxi/campaign' && req.method() === 'POST') {
        const body = req.postDataJSON()
        if (body.planId === 'new' || body.planId === 'second') {
          assert.equal(body.accountIds.length,16)
          assert.equal(body.runDate, '2026-11-21')
          assert.deepEqual(body.weekdays, [])
          assert.equal(body.burstCount, 3)
          assert.equal(body.intervalMs, 750)
          assert.equal(body.phrase.date, body.runDate)
          assert.equal(body.phrase.message, '第二场独立口令')
          const { phrase, ...config } = body
          secondary = {planId:'second', settings:{...config,planId:'second',revision:(secondary?.settings.revision || 0)+1},
            phrase: {...phrase, revision: 1}}
          data = {...snapshot,plans:plans(),savedPlanId:'second'}
        } else {
        assert.equal(body.accountIds.length,16)
        assert.deepEqual(body.weekdays, [2, 4]); assert.equal(body.startTime, '09:59:59.100'); assert.equal(body.endTime, '10:00:06.000'); assert.ok(!('reminderTime' in body)); assert.equal(body.burstCount, 10)
        saveCount++; snapshot.settings = body; data = {...snapshot,plans:plans()}
        }
      } else if (path === '/lingxi/campaign/phrase-for-date') {
        assert.deepEqual(req.postDataJSON(), { planId:'second', date:'2026-11-22' })
        data = {date:'2026-11-22',message:'另一天的已存口令',revision:2}
      } else if (path === '/lingxi/campaign/phrase') {
        if (failPhrase) return route.fulfill({ status: 503, json: { ok: false, message: '合成口令保存失败' } })
        if (req.postDataJSON().planId === 'second') {
          assert.equal(req.postDataJSON().revision,0)
          secondary.phrase = {...req.postDataJSON(),revision:1}
          data = {phrase:secondary.phrase}
        } else {
        assert.deepEqual(req.postDataJSON(), { date: '2026-11-19', message: '今天的合成口令' })
        snapshot.phrase.message = req.postDataJSON().message
        data = { phrase: snapshot.phrase }
        }
      } else if (path === '/lingxi/campaign/test-all') {
        if (testAllCount === 0) assert.deepEqual(req.postDataJSON(), {planId:'weekly',phraseDate:'2026-11-19'})
        else {
          assert.deepEqual(req.postDataJSON(), {planId:'second',revision:1,phraseDate:'2026-11-21',phraseRevision:1})
          snapshot.runs = [{ id:'second-test',kind:'test',title:'灵犀口令一键测试',state:'completed',tasks:[],taskIds:[],
            planId:'second',planRevision:1,phraseDate:'2026-11-21',phraseRevision:1,testSummary:'有效 13 · 无效 1 · 待确认 2' }]
        }
        testAllCount++
        data = { runId: 'fixture-run', taskIds: [], accountIds: secondary?.settings.accountIds || snapshot.settings.accountIds, phraseDate: secondary?.phrase.date || '2026-11-19', scheduledAt: snapshot.serverTime }
      } else if (path === '/lingxi/campaign/test') {
        assert.deepEqual(req.postDataJSON(), { accountId: 'fixture-0', message: '今天的合成口令' })
        testCount++
        snapshot.tasks = [{ id: 'old', accountId: 'fixture-0', state: 'failed', lastResult: '旧的失败记录', lastFinishedAt: '2026-11-19T09:48:01+08:00' },
          { id: 'fixture-task', lastFinishedAt: '2026-11-19T01:48:06Z', accountId: 'fixture-0', state: 'completed', isTest: true, completedCount: 1, burstCount: 1, remaining: 0, dueAt: '2026-11-19T09:48:05+08:00', burstResults: [{ number: 1, state: 'completed', sentAt: '2026-11-19T09:48:05.123+08:00', finishedAt: '2026-11-19T09:48:06.456+08:00', output: '合成回复'.repeat(30), conversationId: 'fixture-conversation' }] }]
        data = { task: snapshot.tasks[0] }
      } else if (path === '/lingxi/campaign/test-notification') {
        notifyCount++; snapshot.notifications = [{ id: 'fixture-notice', title: '灵犀口令推送测试', state: 'submitted', updatedAt: snapshot.serverTime }]; data = { queued: true }
      } else if (path === '/lingxi/campaign/query-prizes') {
        assert.deepEqual(req.postDataJSON(), {})
        if (failQuery) return route.fulfill({ status: 503, json: { ok: false, message: '合成奖品查询失败' } })
        queryCount++
        snapshot.runs = [{ id: 'fixture-prize-query', kind: 'prize-query', title: '灵犀口令奖品查询', state: 'running', accountCount: 16, completedCount: 1, scheduledAt: snapshot.serverTime, taskIds: ['fixture-task'], tasks: snapshot.tasks }]
        data = { runId: 'fixture-prize-query', accountIds: snapshot.settings.accountIds, phraseDate: snapshot.phrase.date }
      } else throw new Error('Unexpected request: ' + path)
      return route.fulfill({ json: { ok: true, data } })
    })
    await page.goto(base + '/v2/workspace/commands')
    await page.locator('.campaign-nav').waitFor()
    assert.equal(await page.getByLabel('刷新口令任务').count(), 0, '口令页只保留顶部刷新')
    await page.getByRole('heading', { name: '灵犀口令', exact: true }).waitFor()
    assert.equal(await page.locator('.panel-page h1:visible').count(),0)
    const planRows = page.getByRole('table',{name:'灵犀口令定时计划'}).locator('tbody tr')
    await page.getByRole('button',{name:'选择 历史计划',exact:true}).waitFor()
    assert.deepEqual(await planRows.locator('th button[aria-label^="选择 "]').allTextContents(), ['即将计划','默认计划','后续计划','历史计划','停用近时计划','未来计划'])
    assert.deepEqual(await planRows.locator('th small').allTextContents(), ['即将开始','未开始','未开始','已结束','即将开始','未开始'])
    await page.screenshot({path:output+'/'+width+'-plan-statuses.png',fullPage:true})
    timingFixtures = []
    await page.getByRole('button',{name:'刷新面板',exact:true}).click()
    await page.getByRole('button',{name:'选择 历史计划',exact:true}).waitFor({state:'detached'})
    const planSwitch = page.getByRole('switch',{name:'计划开关 默认计划',exact:true})
    assert.ok((await planSwitch.boundingBox()).height <= 24,'开关保持标准控件高度，不能被名称按钮样式撑高')
    assert.equal(await planSwitch.getAttribute('aria-checked'),'true')
    failToggle = true
    await planSwitch.click()
    await page.getByRole('alert').filter({hasText:'合成计划开关保存失败'}).waitFor()
    assert.equal(await planSwitch.getAttribute('aria-checked'),'true','失败不得误显示已关闭')
    failToggle = false
    await planSwitch.click()
    await page.locator('.ant-message-notice').filter({hasText:'已关闭，停止后续发送'}).waitFor()
    assert.equal(await planSwitch.getAttribute('aria-checked'),'false')
    await page.reload()
    await planSwitch.waitFor()
    assert.equal(await planSwitch.getAttribute('aria-checked'),'false','刷新保留关闭状态')
    assert.equal(await page.getByRole('button',{name:'一键测试 默认计划',exact:true}).isDisabled(),true)
    await planSwitch.click()
    await page.locator('.ant-message-notice').filter({hasText:'已开启'}).waitFor()
    assert.equal(await planSwitch.getAttribute('aria-checked'),'true')
    assert.equal(toggleCount,2)
    assert.equal(await page.getByRole('button', { name: '查询全部账号奖品', exact: true }).isDisabled(), true)
    assert.ok(await page.getByRole('button',{ name:'一键测试 默认计划' }).isDisabled())
    const click = name => page.getByRole('button',{name,exact:true}).click()
    const cancel = () => page.locator('.command-footer button').first().click()
    await click('默认计划 的当日口令')
    await page.getByRole('textbox', {name:'当日口令', exact:true}).fill('   ')
    assert.ok(await page.getByRole('button',{name:'保存口令'}).isDisabled())
    await page.getByRole('textbox', { name: '当日口令', exact: true }).fill('今天的合成口令')
    if (width === 1440) await page.waitForTimeout(3200)
    assert.equal(await page.getByRole('textbox', { name: '当日口令', exact: true }).inputValue(), '今天的合成口令', '轮询保留未保存草稿')
    failPhrase = true
    await page.getByRole('button', { name: '保存口令', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: '合成口令保存失败' }).waitFor()
    assert.equal(await page.getByRole('textbox', { name: '当日口令', exact: true }).inputValue(), '今天的合成口令')
    failPhrase = false
    await page.getByRole('button', { name: '保存口令', exact: true }).click()
    await page.locator('.ant-message-notice').filter({ hasText: '当日口令已保存' }).waitFor()
    await click('编辑 默认计划')
    await page.getByText('参与账号 · 已选 1', {exact:true}).waitFor()
    const verifyPending = page.getByRole('button', { name:'核验原选的 15 个待确认号码', exact:true })
    await verifyPending.waitFor()
    assert.equal(await page.getByText('App 登录状态待确认', {exact:true}).count(), 15)
    await page.getByText('原计划可选 1/20 · 全部可选 1 个号码').waitFor()
    await page.getByText(/App 核验至 .*12:55/).waitFor()
    await page.getByText(/灵犀核验至 .*12:56/).waitFor()
    assert.equal(rechecked.length, 0, '打开计划不触发真实核验')
    assert.equal(saveCount, 0)
    if (width === 1440 || width === 320) {
      await verifyPending.click()
      await page.getByText('核验完成，未修改计划。').waitFor()
      assert.equal(rechecked.length, 15)
    } else {
      const last = page.getByRole('checkbox',{name:/0015/})
      await last.uncheck()
      if (width === 1024) {
        // 旧请求未返回前收到另一个登录页的更新，须继续读取，不能丢失最后一次变化。
        let unblock
        holdPool = new Promise(resolve => { unblock = resolve })
        const incoming = page.waitForRequest(req => req.url().endsWith('/lingxi/campaign/accounts'))
        const reads = poolReads, before = accountReads
        await click('重新核对')
        await incoming
        pendingApp.clear()
        await page.evaluate(() => {
          const updates = new BroadcastChannel('shared-app-accounts')
          updates.postMessage({type:'accounts-changed'})
          updates.close()
        })
        await page.waitForTimeout(300)
        unblock()
        await page.getByText('原计划可选 16/20 · 全部可选 16 个号码').waitFor({ timeout: 4000 })
        assert.equal(poolReads, reads + 2)
        await page.getByRole('button', {name:'取消', exact:true}).waitFor()
        await page.waitForTimeout(220)
        assert.equal(accountReads, before + 1, '主页面的已保存账号和测试入口也应刷新')
      } else {
        pendingApp.clear()
        await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      }
      await page.getByText('参与账号 · 已选 15', {exact:true}).waitFor()
      assert.equal(await last.isChecked(), false, '刷新不得恢复用户手动取消的勾选')
      await last.check()
      assert.equal(rechecked.length, 0, '切回页面只读核对')
    }
    await page.getByText('参与账号 · 已选 16', {exact:true}).waitFor()
    assert.equal(saveCount, 0, '核验不改动原计划')
    async function chooseTime(name, time, confirm = true) {
      const trigger = page.getByRole('button', { name, exact: true })
      if (width < 768) await trigger.tap()
      else await trigger.click()
      const picker = page.getByRole('dialog', { name, exact: true })
      const [clock, milliseconds = '000'] = time.split('.')
      for (const [index, part] of ['小时', '分钟', '秒'].entries()) {
        await picker.getByLabel(part, { exact: true }).click()
        await page.locator('.ant-select-dropdown:visible').getByTitle(clock.split(':')[index], { exact: true }).click()
      }
      await picker.getByLabel('毫秒', { exact: true }).fill(milliseconds)
      const box = await picker.boundingBox()
      assert.ok(box && box.x >= 0 && box.x + box.width <= width, '时间选择器须完整显示在屏幕内')
      await picker.getByRole('button', { name: confirm ? '确定' : '取消', exact: true }).click()
      assert.equal(await trigger.textContent(), confirm ? `${clock}.${milliseconds.padStart(3, '0')}` : '10:00:00.000')
    }
    await chooseTime('开始时间', '12:01:02.000', false)
    await chooseTime('开始时间', '23:59:57.500')
    await page.getByText(/23:49:57.500 预热 · 次日 00:00:02.500 结束/).waitFor()
    assert.equal(await page.getByRole('button', {name:'结束时间', exact:true}).textContent(), '00:00:02.500')
    assert.ok(await page.getByRole('checkbox', {name:/0019/}).isDisabled())
    await page.screenshot({path:output+'/'+width+'-midnight.png'})
    await chooseTime('开始时间', '09:59:59.100')
    await chooseTime('结束时间', '10:00:06.000')
    assert.equal(await page.getByText('缺口令提醒').count(),0)
    if (width === 1440) {
      pendingApp.add(accounts[2].id)
      await click('保存计划')
      await page.getByText(/参与账号的授权状态已变化/).waitFor()
      assert.equal(saveCount, 0, '保存前资格发生变化，不能静默改写名单')
      pendingApp.clear()
      await click('重新核对')
      await page.getByText('参与账号 · 已选 16', {exact:true}).waitFor()
    }
    await page.getByRole('button', { name: '保存计划', exact: true }).click()
    await page.locator('.ant-message-notice').filter({ hasText: '每周计划已保存' }).waitFor()
    assert.equal(saveCount, 1)
    await page.getByRole('tab', { name: '口令与状态', exact: true }).click()
    await page.getByText(/已保存计划中的 16 个账号，其中 HAR 15 个/).waitFor()
    await page.getByRole('button', { name: '一键测试 默认计划', exact: true }).click()
    await page.locator('.ant-message-notice').filter({ hasText: '已安排 16 个账号，每号一次' }).waitFor()
    assert.equal(testAllCount, 1)
    await page.getByLabel('测试账号', { exact: true }).selectOption('fixture-0')
    page.once('dialog', dialog => dialog.dismiss())
    await page.getByRole('button', { name: '单账号测试', exact: true }).click()
    assert.equal(testCount, 0, '取消确认不能真实发送')
    page.once('dialog', dialog => dialog.accept())
    await page.getByRole('button', { name: '单账号测试', exact: true }).click()
    await page.getByRole('tab', {name:'执行记录',exact:true}).click()
    await page.getByText('第 1 次 · 已收到回复', { exact: true }).waitFor()
    assert.equal(testCount, 1)
    const history = page.getByRole('button', {name:'历史记录（2）'})
    await history.waitFor()
    assert.equal(await page.getByText('旧的失败记录').isVisible(), false)
    await history.click()
    await page.getByText('旧的失败记录').waitFor()
    await page.getByRole('button', {name:'收起历史记录'}).click()
    await page.getByRole('tab', {name:'口令与状态',exact:true}).click()
    await click('默认计划 的当日口令')
    await page.getByRole('textbox', { name: '当日口令', exact: true }).fill('未保存的另一条口令')
    await cancel()
    failQuery = true
    await page.getByRole('button', { name: '查询全部账号奖品', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: '合成奖品查询失败' }).waitFor()
    assert.equal(queryCount, 0)
    await page.getByRole('tab', {name:'执行记录',exact:true}).click()
    assert.equal(await page.getByText('第 1 次 · 已收到回复', { exact: true }).isVisible(), true)
    await page.getByRole('tab', {name:'口令与状态',exact:true}).click()
    failQuery = false
    await page.getByRole('button', { name: '查询全部账号奖品', exact: true }).click()
    await page.locator('.ant-message-notice').filter({ hasText: '已安排 16 个账号逐号查询奖品' }).waitFor()
    assert.equal(queryCount, 1)
    assert.equal(await page.getByRole('button', { name: '奖品查询中…', exact: true }).isDisabled(), true)
    await page.getByRole('status').filter({ hasText: '已完成 1/16 个号码' }).waitFor()
    await page.reload()
    assert.equal(await page.getByRole('button', { name: '奖品查询中…', exact: true }).isDisabled(), true, '刷新后不能重复查询')
    snapshot.runs[0].state = 'completed'; snapshot.runs[0].completedCount = 16
    await page.getByLabel('刷新面板', { exact: true }).click()
    await page.getByRole('button', { name: '查询全部账号奖品', exact: true }).waitFor()
    await page.getByRole('tab', {name:'执行记录',exact:true}).click()
    await page.getByRole('tab', {name:'口令与状态',exact:true}).click()
    await page.screenshot({path:output+'/'+width+'-overview.png',fullPage:true})
    await page.getByRole('tab', {name:'执行记录',exact:true}).click()
    const batchLog = page.getByRole('region', { name: '任务批次日志', exact: true })
    await batchLog.getByRole('button', { name: '查看本次完整日志', exact: true }).click()
    await batchLog.getByRole('link', { name: '完整回复', exact: true }).waitFor()
    await batchLog.getByRole('button', { name: '收起完整日志', exact: true }).click()
    await page.getByRole('tab', {name:'口令与状态',exact:true}).click()
    await page.getByRole('button', { name: '测试推送', exact: true }).click()
    await page.getByRole('tab', {name:'推送记录',exact:true}).click()
    await page.getByText('灵犀口令推送测试 · 已提交推送', { exact: true }).waitFor()
    assert.equal(notifyCount, 1)
    fail = true
    await page.getByLabel('刷新面板', { exact: true }).click()
    await page.getByRole('alert').filter({ hasText: '合成刷新失败' }).waitFor()
    await page.getByRole('tab', {name:'执行记录',exact:true}).click()
    assert.equal(await page.getByText('第 1 次 · 已收到回复', { exact: true }).isVisible(), true)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), '页面不能横向溢出')
    await page.evaluate(() => scrollTo(0, 0))
    await page.screenshot({ path: `${output}/${width}-records.png`, fullPage: true })
    await page.getByRole('tab', {name:'口令与状态',exact:true}).click()
    await page.screenshot({ path: `${output}/${width}-commands.png`, fullPage: true })
    fail = false
    await page.reload()
    await click('默认计划 的当日口令')
    assert.equal(await page.getByRole('textbox', { name: '当日口令', exact: true }).inputValue(), '今天的合成口令')
    await cancel()
    const previousTasks = snapshot.tasks
    snapshot.tasks = accounts.map((account,index)=>({id:'page-'+index,accountId:account.id,
      state:index%2 ? 'failed':'completed',lastFinishedAt:'2026-11-19T09:50:00+08:00',
      completedCount:1,remaining:0,burstCount:1,burstResults:[]}))
    await page.getByLabel('刷新面板',{exact:true}).click()
    await page.getByRole('tab',{name:'执行记录',exact:true}).click()
    const records = page.getByRole('region',{name:'任务执行记录',exact:true})
    await records.getByRole('article').first().waitFor()
    assert.equal(await records.getByRole('article').count(),10)
    await records.getByTitle('2',{exact:true}).click()
    assert.equal(await records.getByRole('article').count(),10)
    await page.getByRole('textbox',{name:'搜索执行号码'}).fill('0019')
    assert.equal(await records.getByRole('article').count(),1)
    await page.getByRole('textbox',{name:'搜索执行号码'}).fill('not-a-phone')
    await page.getByText('没有匹配的记录',{exact:true}).waitFor()
    assert.equal(await records.getByRole('article').count(),0)
    await page.getByRole('textbox',{name:'搜索执行号码'}).fill('')
    await page.getByRole('combobox',{name:'执行结果筛选'}).click()
    await page.locator('.ant-select-dropdown:visible').getByTitle('未完成',{exact:true}).click()
    assert.equal(await records.getByRole('article').count(),10)
    await page.screenshot({path:output+'/'+width+'-filtered-records.png',fullPage:true})
    snapshot.tasks = previousTasks
    await page.getByRole('tab',{name:'口令与状态',exact:true}).click()
    await page.getByRole('tab',{name:'口令与状态',exact:true}).press('ArrowRight')
    assert.equal(await page.getByRole('tab',{name:'执行记录'}).getAttribute('aria-selected'),'true')
    await page.getByRole('tab',{name:'执行记录',exact:true}).press('ArrowLeft')
    snapshot.serverTime = '2026-11-19T10:00:00+08:00'
    await page.reload()
    await click('默认计划 的当日口令')
    assert.equal(await page.getByRole('button', { name: '保存口令', exact: true }).isEnabled(), true)
    await page.getByRole('button', { name: '保存口令', exact: true }).click()
    await page.locator('.ant-message-notice').filter({ hasText: '当日口令已保存' }).waitFor()
    await click('新增计划')
    assert.equal(await page.getByRole('button',{name:'开始时间',exact:true}).textContent(),'09:49:05.000')
    assert.equal(await page.getByRole('button',{name:'结束时间',exact:true}).textContent(),'09:49:10.000')
    assert.equal(await page.getByLabel('每号发送次数',{exact:true}).inputValue(),'5')
    assert.equal(await page.getByRole('checkbox',{name:'启用计划',exact:true}).isChecked(),true,'新建计划默认开启')
    await page.getByLabel('计划名称',{exact:true}).fill('午间计划')
    await page.getByText('指定日期',{exact:true}).click()
    await page.getByLabel('执行日期',{exact:true}).click()
    await page.locator('.ant-picker-dropdown:visible td[title="2026-11-21"]').click()
    await page.getByLabel('每号发送次数',{exact:true}).selectOption('3')
    await page.getByLabel('发送频率',{exact:true}).selectOption('fixed')
    const gap = page.getByLabel('间隔（毫秒）')
    await gap.fill('2500')
    assert.ok(await page.getByRole('button',{name:'保存计划'}).isDisabled())
    await gap.fill('750')
    const input = page.getByRole('textbox',{name:'当日口令',exact:true})
    assert.equal(await input.inputValue(),'')
    assert.ok(await page.getByRole('button',{name:'保存计划'}).isDisabled())
    await input.fill('第二场独立口令')
    await page.getByRole('checkbox',{name:'启用计划'}).check()
    await page.getByLabel('筛选账号').fill('0000')
    await page.getByLabel('筛选账号').fill('')
    await click('仅选 App 与灵犀均有效（16）')
    const editor = page.getByRole('dialog',{name:'新增计划'})
    assert.ok(await editor.evaluate(el=>el.scrollWidth <= el.clientWidth+1 && el.getBoundingClientRect().right <= innerWidth))
    assert.ok(await editor.locator('.ant-modal-body').evaluate(el=>el.scrollWidth <= el.clientWidth+1))
    await editor.locator('.ant-modal-body').evaluate(el => el.scrollTop = 0)
    await page.screenshot({path:output+'/'+width+'-editor.png'})
    await click('保存计划')
    await page.getByText('指定日期计划已保存',{exact:true}).waitFor()
    await click('选择 默认计划')
    await click('一键测试 午间计划')
    await page.locator('.ant-message-notice').filter({ hasText: '已安排 16 个账号，每号一次' }).waitFor()
    await page.getByText('最近测试 · 有效 13 · 无效 1 · 待确认 2').waitFor()
    assert.equal(testAllCount,2)
    await page.screenshot({path:output+'/'+width+'-test-result.png',fullPage:true})
    assert.ok(await page.getByRole('button',{name:'查询全部账号奖品'}).isDisabled())
    await page.getByText('间隔 750 ms').waitFor()
    assert.equal(snapshot.phrase.message,'今天的合成口令')
    await click('默认计划 的当日口令')
    assert.equal(await input.inputValue(),'今天的合成口令')
    await page.reload()
    await click('午间计划 的指定日期口令')
    assert.equal(await input.inputValue(),'第二场独立口令')
    await input.fill('未保存草稿')
    await cancel()
    await click('编辑 午间计划')
    assert.equal(await input.inputValue(),'第二场独立口令')
    assert.equal(await gap.inputValue(),'750')
    await page.getByLabel('执行日期',{exact:true}).click()
    await page.locator('.ant-picker-dropdown:visible td[title="2026-11-22"]').click()
    await page.waitForFunction(() => document.querySelector('.command-fields textarea')?.value === '另一天的已存口令', null, {timeout: 5000})
    assert.match(await input.locator('..').innerText(), /2026-11-22 口令/)
    assert.equal(await input.inputValue(),'另一天的已存口令')
    await input.fill('不应覆盖原定日期')
    await page.getByLabel('执行日期',{exact:true}).click()
    await page.locator('.ant-picker-dropdown:visible td[title="2026-11-21"]').click()
    assert.equal(await input.inputValue(),'第二场独立口令')
    await page.getByLabel('计划名称',{exact:true}).fill('午间第二场')
    await click('保存计划')
    await page.getByText('指定日期计划已保存',{exact:true}).waitFor()
    await click('选择 默认计划')
    assert.ok(await page.getByRole('button',{name:'一键测试 默认计划'}).isEnabled())
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1))
    await page.screenshot({path:output+'/'+width+'-plans.png',fullPage:true})
    if (width < 992) await page.getByRole('button', { name: '打开导航', exact: true }).click()
    await page.getByRole('navigation', { name: 'V2 管理导航' }).filter({ visible: true }).getByRole('link', { name: '灵犀对话', exact: true }).click()
    await page.getByRole('navigation', {name:'灵犀对话视图'}).getByRole('link',{name:'定时发送',exact:true}).click()
    await page.getByRole('checkbox', { name: /138\*\*\*\*0000/ }).check()
    await page.getByLabel('发送口令', { exact: true }).fill('合成定时口令')
    const timeTrigger = page.getByRole('button', { name: '首次发送时间', exact: true })
    if (width < 768) await timeTrigger.tap()
    else await timeTrigger.click()
    const datePicker = page.getByRole('dialog', { name: '首次发送时间', exact: true })
    await datePicker.getByLabel('日期', { exact: true }).click()
    await page.locator('.ant-picker-dropdown:visible').getByTitle('2026-12-01', { exact: true }).click()
    for (const [part, clock] of [['小时', '12'], ['分钟', '34'], ['秒', '56']]) {
      await datePicker.getByLabel(part, { exact: true }).click()
      await page.locator('.ant-select-dropdown:visible').getByTitle(clock, { exact: true }).click()
    }
    await datePicker.getByLabel('毫秒', { exact: true }).fill('100')
    await datePicker.getByRole('button', { name: '确定', exact: true }).click()
    assert.equal(await timeTrigger.textContent(), '2026-12-01 12:34:56.100')
    await page.getByRole('button', { name: '为 1 个账号保存计划', exact: true }).click()
    await page.locator('.ant-message-notice').filter({ hasText: '已保存 1 个账号的计划' }).waitFor()
    await page.close()
  }
  assert.deepEqual(issues, [])
  console.log('口令任务和定时发送：1440/1024/390/320px 必填校验、分计划测试、口令判定、周计划、指定日期、改期、频率、草稿、奖品查询进度与防重、批次日志、部分失败、推送状态及刷新通过；全部使用合成接口。截图：' + output)
} finally { await browser.close() }
