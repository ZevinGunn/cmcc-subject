import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { chromium } from 'playwright'
import { createServer } from 'vite'

const cacheDir = await mkdtemp('/tmp/task-vite-')
const server = await createServer({ cacheDir, server: { host: '127.0.0.1', port: 4173, hmr: false, watch: null }, logLevel: 'error' })
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
const stamp = new Date().toISOString()
const sample = (id, failed = false) => ({
  id, type: 'sign', status: failed ? 'failed' : 'success', scopeType: 'account', scopeId: 'fixture-only',
  source: 'manual', totalCount: 16, completedCount: 16, successCount: failed ? 0 : 16,
  failedCount: failed ? 16 : 0, skippedCount: 0, createdAt: stamp, updatedAt: stamp, items: [],
})
const latest = Array.from({ length: 15 }, (_, i) => sample('fixture-' + i))
const counts = { all: 16, done: 16, failed: 1, active: 0 }
const oldest = sample('fixture-15', true)

try {
  await server.listen()
  const origin = new URL(server.resolvedUrls.local[0]).origin
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, reducedMotion: 'reduce', serviceWorkers: 'block' })
    page.setDefaultTimeout(10000)
    const failures = []
    const schedule = {
      id: 'daily', name: '合成每日计划', action: 'ck_maintenance', enabled: true,
      scopeType: 'admin_all', times: ['08:00', '15:00'], timezone: 'Asia/Shanghai', updatedAt: stamp, createdAt: stamp,
    }
    const edits = []
    const queries = []
    let delayExport = true
    const downloads = []
    let releaseTasks, releasePlans
    const firstHistory = new Promise(resolve => { releaseTasks = resolve })
    const firstPlans = new Promise(resolve => { releasePlans = resolve })
    page.on('download', download => downloads.push(download))
    page.on('pageerror', err => failures.push(err.message))
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url())
      if (url.origin !== origin) return route.abort()
      if (!url.pathname.startsWith('/api/')) return route.continue()
      const reply = data => route.fulfill({ json: { ok: true, data } })
      if (url.pathname === '/api/admin/me') return reply({ admin: { username: '界面测试' } })
      if (url.pathname === '/api/access-logs/page-view') return reply({})
      if (req.method() === 'GET' && url.pathname === '/api/tasks/schedules/list') {
        await firstPlans
        return reply({ schedules: [schedule] })
      }
      if (req.method() === 'PUT' && url.pathname === '/api/tasks/schedules/daily') {
        const change = req.postDataJSON()
        edits.push(change)
        if (edits.length === 1) return route.fulfill({ status: 503, json: { ok: false, message: '模拟保存失败' } })
        Object.assign(schedule, change)
        return reply({ schedule })
      }
      if (req.method() === 'GET' && url.pathname === '/api/tasks/fixture-15') {
        return reply({ task: { ...oldest, items: [
          { id: 'hidden-item', accountId: 'hidden-id', accountLabel: '19900001234', status: 'failed',
            message: '合成失败消息', startedAt: stamp, finishedAt: new Date(Date.parse(stamp) + 110).toISOString() },
          { id: 'hidden-2', accountId: 'sensitive', accountLabel: '=formula', status: 'pending' },
        ] } })
      }
      if (req.method() === 'GET' && url.pathname === '/api/tasks/list') {
        const params = Object.fromEntries(url.searchParams)
        if (params.view !== 'history') return reply({ tasks: latest, summary: {
          day: stamp.slice(0, 10), runningCount: 0, todayFinishedTasks: 16, todaySuccessfulItems: 240,
        } })
        await firstHistory
        queries.push(params)
        if (params.q === '超时') return route.fulfill({ status: 503, json: { ok: false, message: '测试读取失败' } })
        const scoped = params.q || params.suffix || params.scheduleId || params.accountId
        const filtered = scoped || params.status === 'failed'
        if (params.export) {
          if (delayExport) {
            delayExport = false
            await new Promise(resolve => setTimeout(resolve, 750))
          }
          return reply({ tasks: filtered || params.before ? [oldest] : latest,
            exportPage: { next: filtered || params.before ? undefined : stamp + '|fixture-14' } })
        }
        return reply({
          tasks: filtered || params.before ? [oldest] : latest,
          history: { counts: scoped ? { ...counts, all: 1, done: 1 } : counts,
            completed: filtered ? 16 : 256, success: filtered ? 0 : 240,
            next: filtered || params.before ? undefined : stamp + '|fixture-14' },
        })
      }
      failures.push(req.method() + ' ' + url.pathname)
      return route.abort()
    })
    const button = name => page.getByRole('button', { name })
    const marker = page.locator('.job-runs .job-failures')
    const noOverflow = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false)
    async function checkWaiting(selector, create, release) {
      try {
        const area = page.locator(selector + '[aria-busy="true"]')
        await area.locator('thead').waitFor({ state: 'attached' })
        assert.equal(await area.locator('input').first().isVisible(), true)
        assert.equal(await button(create).isDisabled(), true)
        assert.equal(await area.locator('.ant-empty,.ant-skeleton,.panel-skeleton').count(), 0)
        assert.doesNotMatch(await area.textContent(), /正在|暂无|尚未创建|没有符合|已完成 0/)
        await noOverflow()
      } finally {
        release()
      }
    }
    await page.goto(origin + '/v2/tasks')
    await checkWaiting('.job-history', '新建任务', releaseTasks)
    await button('下一页').waitFor()
    await noOverflow()
    async function csv(name, count) {
      const [download] = await Promise.all([page.waitForEvent('download'), button(name).click()])
      const body = await readFile(await download.path(), 'utf-8')
      assert.equal(body.trimEnd().split('\r\n').length, count + 1)
      assert.doesNotMatch(body, /19900001234|hidden|fixture-|formula|合成失败消息|sensitive/)
      return body
    }
    await Promise.all([
      page.waitForRequest(request => request.url().includes('export=1')),
      button('导出筛选结果').click(),
    ])
    await button('取消导出').click()
    await button('导出筛选结果').waitFor()
    assert.equal(downloads.length, 0)
    await csv('导出本页摘要', 15)
    await csv('导出筛选结果', 16)
    await button('下一页').click()
    await marker.waitFor()
    assert.equal(queries.at(-1).before, stamp + '|fixture-14')
    await button('查看详情').click()
    const drawer = page.getByRole('dialog', { name: '任务详情' })
    await drawer.getByText('199****1234', { exact: true }).waitFor()
    await drawer.getByText('耗时 110 ms', { exact: true }).waitFor()
    const report = await csv('导出逐号明细', 2)
    assert.match(report, /1234/)
    assert.match(report, /110 ms/)
    await button('关闭任务详情').click()
    await drawer.waitFor({state:'hidden'})
    await button('上一页').click()
    await button('下一页').waitFor()
    await button(/含失败/).click()
    await marker.waitFor()
    assert.equal(queries.at(-1).status, 'failed')
    const tail = page.getByLabel('手机号后四位')
    await tail.fill('3456')
    await button(/全部\s*1$/).waitFor()
    assert.equal(queries.at(-1).suffix, '3456')
    await csv('导出筛选结果', 1)
    assert.equal(queries.at(-1).suffix, '3456')
    assert.equal(queries.at(-1).status, 'failed')
    await noOverflow()
    await page.getByLabel('搜索任务名称或编号').fill('超时')
    await page.getByText('历史记录读取失败，请重试').waitFor()
    await button('重置筛选').click()
    await button('下一页').waitFor()
    await page.goto(origin + '/v2/tasks?accountId=fixture-only&scheduleId=daily')
    await marker.waitFor()
    assert.equal(queries.at(-1).scheduleId, 'daily')
    assert.equal(queries.at(-1).accountId, 'fixture-only')
    await noOverflow()
    await page.goto(origin + '/v2/automations?scheduleId=daily')
    await checkWaiting('.job-automations', '新建计划', releasePlans)
    await page.getByText(/下次（北京）/).waitFor()
    await noOverflow()
    await button('编辑计划 合成每日计划').click()
    const dialog = page.getByRole('dialog', { name: '编辑自动化计划' })
    await dialog.waitFor()
    await page.getByLabel('计划名称').fill('保留多时点')
    await button('添加时间').click()
    assert.equal(await button('保存修改').isDisabled(), true)
    await button('移除时间 3').click()
    await button('保存修改').click()
    await dialog.getByText('模拟保存失败').waitFor()
    assert.equal(await page.getByLabel('计划名称').inputValue(), '保留多时点')
    await button('保存修改').click()
    await button('编辑计划 保留多时点').waitFor()
    assert.deepEqual(edits, Array(2).fill({ name: '保留多时点', times: ['08:00', '15:00'] }))
    await page.getByRole('link', { name: '查看计划记录 保留多时点' }).click()
    await page.waitForURL(origin + '/v2/tasks?scheduleId=daily')
    await marker.waitFor()
    assert.deepEqual(failures, [])
    console.log(width, '延迟加载控件与表头、执行记录翻页、状态、号码、错误恢复、计划与账号筛选、窄屏、多时间点编辑、失败重试、脱敏导出和取消通过')
    await page.close()
  }
} finally {
  await browser.close()
  await server.close()
  await rm(cacheDir, { recursive: true, force: true })
}
