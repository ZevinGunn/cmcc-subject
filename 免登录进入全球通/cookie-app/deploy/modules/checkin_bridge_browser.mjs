// 从 cookie-app 根目录执行 node deploy/modules/checkin_bridge_browser.mjs。
// 真实 React 页面和模块模板之间的确认流程。只从内存响应，浏览器没有通往实际服务的路径。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'
import { chromium } from 'playwright'

const { prefix, html, assets, summary } = JSON.parse(execFileSync(
  '.workspace/activities-venv/bin/python', ['-B', 'deploy/modules/checkin_bridge_fixture.py'],
  { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
))
const accounts = summary.accounts.map(a => ({ ...a, status: a.eligible ? 'active' : 'login_required' }))
const [signed, target, invalid, unknown] = accounts
assert.deepEqual(accounts.map(a => a.today_state), ['signed', 'unsigned', 'unsigned', 'unknown'])
assert.equal(invalid.eligible, false)
const app = await build({
  stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
    import { createRoot } from 'react-dom/client'
    import { BrowserRouter } from 'react-router-dom'
    import PanelProvider from './src/v2/components/PanelProvider'
    import { PanelReadScope } from './src/v2/lib/usePanelRead'
    import CheckinPage from './src/v2/pages/CheckinPage'
    import ModulePage from './src/v2/pages/ModulePage'
    import { moduleViews } from './src/v2/lib/activityNavigation'
    const activity = moduleViews.find(([slug]) => slug === 'checkin')
    const renderManager = onDocument => <ModulePage activity={activity} onDocument={onDocument} />
    createRoot(document.getElementById('app')).render(
      <BrowserRouter><PanelProvider adminPanel><PanelReadScope><CheckinPage renderManager={renderManager} /></PanelReadScope></PanelProvider></BrowserRouter>
    )
  ` },
  write: false, bundle: true, jsx: 'automatic', loader: { '.css': 'empty' },
  define: { 'process.env.NODE_ENV': '"production"' },
})
const origin = 'http://127.0.0.1:4199'
const path = '/v2/activities/checkin'
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
try {
  for (const width of [1440, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.setDefaultTimeout(6000)
    const errors = [], requests = [], beans = []
    page.on('pageerror', e => errors.push(e.message))
    let mode = 'normal', rechecks = 0
    await context.route('**/*', route => {
      const req = route.request()
      const url = new URL(req.url())
      const p = url.pathname
      if (url.origin === origin && req.method() === 'GET') {
        if (p === path) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><style>iframe{width:100%;height:800px;border:0}</style><main id="app"></main><script src="/app.js"></script>' })
        if (p === '/app.js') return route.fulfill({ contentType: 'application/javascript', body: app.outputFiles[0].text })
        if (p === '/legacy') return route.fulfill({ contentType: 'text/html', body: '<iframe src="' + prefix + '/checkin"></iframe>' })
        if (p === prefix + '/checkin') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html })
        if (assets[p]) return route.fulfill({ contentType: assets[p].contentType, body: Buffer.from(assets[p].data, 'base64') })
        if (p === prefix + '/api/checkin/summary') return route.fulfill({ json: summary })
        if (p === prefix + '/api/checkin/beans') {
          beans.push(url.searchParams.get('login_id'))
          return route.fulfill({ json: { tasks: [], prizes: [], balance: 42 } })
        }
        if (p === prefix + '/api/checkin/beans/tasks') return route.fulfill({ json: { records: {}, running: [] } })
        if (p === prefix + '/api/checkin/status') {
          requests.push(url.searchParams.get('login_id'))
          if (mode === 'failure') return route.fulfill({ status: 503, json: { error: '暂不可用' } })
          const rows = structuredClone(accounts)
          const tasks = []
          if (mode === 'expired') rows[1].status = 'login_required'
          if (mode === 'unknown') rows[1].today_state = 'unknown'
          if (mode === 'running') tasks.push({ id: 'busy', login_id: target.id, kind: 'signin', state: 'running', history: [] })
          if (mode === 'changed' && !url.searchParams.has('login_id')) {
            rechecks++
            rows[1].today_state = 'signed'
          }
          return route.fulfill({ json: { accounts: rows, tasks, products: [], automation: {}, server_time: summary.server_time } })
        }
        if (p === prefix + '/api/navigation/issues') return route.fulfill({ json: { counts: {} } })
        if (p === prefix + '/api/features') return route.fulfill({ json: { features: [] } })
        if (p === prefix + '/api/lingxi/tasks') return route.fulfill({ json: { tasks: [] } })
        if (p === prefix + '/recharge/api/accounts') return route.fulfill({ json: { accounts: [] } })
      }
      errors.push(req.method() + ' ' + p)
      return route.abort()
    })
    try {
      await page.goto(origin + path)
      const start = page.getByRole('button', { name: target.phone_masked + ' 一键签到', exact: true })
      await start.waitFor()
      assert.equal(await page.getByRole('button', { name: /一键签到/ }).count(), 1)
      await start.click()
      const frame = page.frameLocator('iframe')
      const dialog = frame.locator('#checkin-editor[open]')
      await dialog.waitFor()
      assert.equal(await page.evaluate(() => document.querySelector('iframe').contentWindow.panelCheckin.version), 1)
      assert.equal(await frame.locator('#checkin-account-select').inputValue(), target.id)
      assert.match(await dialog.locator('#checkin-editor-description').innerText(), /199\*\*\*\*0001/)
      assert.deepEqual(await dialog.locator('input:checked').evaluateAll(nodes => nodes.map(n => n.value)), [target.id])
      assert.ok(await dialog.getByRole('button', { name: '开始签到' }).isEnabled())
      await dialog.getByRole('button', { name: '取消', exact: true }).click()
      await start.waitFor()
      assert.equal(new URL(page.url()).search, '')
      assert.deepEqual([...new Set(requests.filter(Boolean))], [target.id])
      // 直接进入管理页不会自动弹框。缺失、错配或未核实的账号均应被拒绝。
      await page.goto(origin + path + '?view=manage')
      await frame.locator('#checkin-sign-now:enabled').waitFor()
      assert.equal(await dialog.count(), 0)
      const ids = ['', 'missing', signed.id, invalid.id, unknown.id]
      assert.deepEqual(await page.evaluate(async ids => {
        const bridge = document.querySelector('iframe').contentWindow.panelCheckin
        const results = []
        for (const id of ids) results.push(await bridge.confirm(id, () => {}))
        return results
      }, ids), ids.map(() => false))
      assert.equal(await dialog.count(), 0)
      const open = action => page.evaluate(action => document.querySelector('iframe').contentWindow.panelCheckin.open(action), action)
      const duplicates = '#checkin-sign-batch,#checkin-configure,#checkin-beans-open,#checkin-open-history,.checkin-channel-entry'
      assert.equal(await frame.locator(duplicates).count(), 5)
      assert.equal(await frame.locator(duplicates).filter({ visible: true }).count(), 0)
      assert.ok(await frame.locator('#checkin-sign-now').isVisible())
      assert.ok(await frame.locator('#checkin-team-preview').isVisible())
      await page.getByRole('button', {name:'组团签到',exact:true}).click()
      await frame.locator('#checkin-team-title:focus').waitFor()
      assert.equal(await open('unknown'), false)
      assert.deepEqual(await page.evaluate(async () => {
        const bridge = document.querySelector('iframe').contentWindow.panelCheckin
        return Promise.all([bridge.open('batch'), bridge.open('beans')])
      }), [true, false])
      assert.equal(await open('settings'), false, '避免覆盖已打开的选择')
      assert.ok(await dialog.locator('#checkin-account-options').isVisible())
      assert.deepEqual(await dialog.locator('input:checked').evaluateAll(nodes => nodes.map(n => n.value)),
        accounts.filter(row => row.status === 'active').map(row => row.id))
      await dialog.getByRole('button', { name: '取消', exact: true }).click()
      assert.equal(await open('settings'), true)
      assert.ok(await dialog.locator('#checkin-automatic-options').isVisible())
      assert.ok(await dialog.getByRole('button', { name: '保存自动任务' }).isVisible())
      await dialog.getByRole('button', { name: '取消', exact: true }).click()
      for (const row of [signed, target]) {
        if (width < 760) await frame.locator('#checkin-account-select').selectOption(row.id)
        else await frame.locator('[data-checkin-account="' + row.id + '"]').click()
        assert.equal(await open('records'), true)
        assert.ok((await frame.locator('#checkin-history-description').innerText()).includes(row.phone_masked))
        await frame.locator('[data-checkin-close="checkin-history"]').click()
        assert.equal(await open('beans'), true)
        await frame.locator('#checkin-beans[data-busy="false"] #checkin-beans-balance').filter({ hasText: '42' }).waitFor()
        assert.ok((await frame.locator('#checkin-beans-account-name').innerText()).includes(row.phone_masked))
        await frame.locator('[aria-label="关闭 AI 豆面板"]').click()
      }
      assert.deepEqual(beans, [signed.id, target.id])
      mode = 'failure'
      await page.evaluate(() => window.addEventListener('message', event => {
        if (event.data?.type === 'cmcc-panel-message') window.received = event.data
      }))
      await frame.locator('#checkin-refresh').click()
      await page.waitForFunction(() => window.received?.level === 'error' && window.received.text.includes('暂不可用'))
      await page.locator('.ant-message').getByText(/暂不可用/).waitFor()
      assert.ok(await frame.locator('#checkin-feedback').isHidden())
      mode = 'normal'
      // 模拟摘要读完后账号失效、状态待核对、任务执行中，以及确认时刚好已签到。
      for (mode of ['expired', 'unknown', 'running', 'changed']) {
        requests.length = 0
        await page.goto(origin + path)
        await start.click()
        await page.getByText('当前号码状态已变化，请返回签到列表核对。', { exact: true }).waitFor()
        assert.equal(await dialog.count(), 0)
        assert.equal(requests[0], target.id, '每次都必须核对点击的账号')
      }
      assert.ok(rechecks > 0, '确认前二次核对已签到时必须撤销弹窗')
      mode = 'normal'
      await page.goto(origin + '/legacy')
      assert.equal(await frame.locator(duplicates).filter({ visible: true }).count(), 5)
      await page.goto(origin + prefix + '/checkin')
      assert.equal(await page.locator(duplicates).filter({ visible: true }).count(), 5)
      assert.equal(await page.evaluate(() => typeof window.panelCheckin), 'undefined')
      mode = 'failure'
      await page.locator('#checkin-refresh').click()
      await page.locator('#checkin-feedback').filter({ hasText: '暂不可用' }).waitFor()
      assert.deepEqual(errors, [], '不允许提交签到、访问外部或请求未知接口')
      console.log(width + 'px 单号确认与四个管理弹窗、账号切换、消息和旧入口兼容通过，零提交')
    } catch (error) {
      console.error({ width, mode, errors })
      throw error
    } finally { await context.close() }
  }
} finally { await browser.close() }
