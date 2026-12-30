import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'

const base = process.env.WORKSPACE_TEST_BASE || 'http://127.0.0.1:4187'
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):\d+$/)
const css = await readFile('deploy/modules/panel.css', 'utf8')
const prefix = '/api/modules/cmcc-1/'
const summary = {
  day: '2026-12-22', server_time: '2026-12-22T11:11:11+08:00',
  accounts: Array.from({ length: 42 }, (_, i) => ({
    id: 'fixture-' + i, phone_masked: i < 2 ? '199****1001' : '199****' + (1000+i),
    today_state: i === 0 || i % 4 === 0 ? 'signed' : i % 3 === 0 ? 'unknown' : 'unsigned',
    month_count: i % 4 ? 4 : null, last_signin_at: i % 4 ? '2026-12-21T07:59:59+08:00' : null,
    eligible: i !== 2, running: i === 5, signin_enabled: i % 4 === 0,
    authorization_note: i === 2 ? '工作台会话维护失败，需核对授权' : '',
    more_history: i === 0, history: i === 3 ? [
      { time: '2026-12-22T11:08:49+08:00', state: 'failed', message: '活动认证连接失败，未提交签到' },
    ] : [{ time: '2026-12-21T07:59:59+08:00', state: 'signed', message: '签到成功' }],
  })),
}

function form(missing) {
  return `<html class="panel-embed"><head><link rel="stylesheet" href="${prefix}static/workspace.css"><style>${css}</style></head>
  <body data-workspace="checkin" class="workspace-app">
    <div class="workspace-topbar">旧版导航</div>
    <main class="portal-shell"><section class="checkin-heading"><h1>签到有礼</h1></section>
      <a href="${prefix}recharge/?tab=tasks&link=not-allowed">计划记录</a>
      <select id="checkin-account-select" disabled></select>
      <button id="checkin-sign-now" type="button" disabled>立即签到</button>
      <dialog id="checkin-editor"><span></span><button>取消</button></dialog>
    </main>
    <script>
    const field=document.querySelector('select'), open=document.querySelector('#checkin-sign-now')
    const editor=document.querySelector('dialog')
    setTimeout(()=>{
      field.add(new Option('199****1001','fixture-0'))
      if (!${missing}) field.add(new Option('199****1001','fixture-1'))
      field.disabled=false
      open.disabled=false
    },60)
    field.addEventListener('change',()=>{open.disabled=true;setTimeout(()=>open.disabled=false,40)})
    window.panelCheckin={version:1, async open(action) {
      editor.querySelector('span').textContent=action
      editor.showModal()
      return true
    }, async confirm(id,closed) {
      await new Promise(resolve=>setTimeout(resolve,100))
      field.value=id
      if(field.value!==id) return false
      editor.querySelector('span').textContent=field.value
      editor.addEventListener('close',closed,{once:true})
      editor.showModal()
      return true
    }}
    open.onclick=()=>{editor.querySelector('span').textContent=field.value;editor.showModal()}
    editor.querySelector('button').onclick=()=>editor.close()
    </script></body></html>`
}
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 920 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(8500)
    let reads = 0, details = 0, forms = 0, missing = false, denied = false
    const unexpected = []
    page.on('pageerror', e => unexpected.push(e.message))
    let releaseSummary, releaseForm
    const firstSummary = new Promise(resolve => { releaseSummary = resolve })
    const firstForm = new Promise(resolve => { releaseForm = resolve })
    const assertPendingFrame = async () => {
      const frame = page.locator('.panel-frame-pending iframe[aria-busy="true"]')
      await frame.waitFor({ state: 'attached' })
      assert.ok(await frame.isVisible(), '等待响应时保留可见的原始内嵌页')
      assert.equal(await page.locator('.panel-skeleton, .ant-skeleton').count(), 0)
      assert.ok(await page.getByRole('tab', {name:'今日签到'}).isVisible())
    }
    await page.route('**/*', async route => {
      const req = route.request()
      const url = new URL(req.url()), path = url.pathname
      if (url.origin === base) {
        if (path === '/api/access-logs/page-view') return route.fulfill({ json: { ok: true } })
        if (req.method() === 'GET') {
          if (!path.startsWith('/api/')) return route.continue()
          if (path === '/api/workspace/v1/number-pool') return route.fulfill({json:{ok:true,data:{numbers:[]}}})
          if (path === '/api/workspace/v1/activity-logs' && url.searchParams.get('slug') === 'checkin') {
            return route.fulfill({json:{ok:true,data:{records:[],unavailable:[],page:1,hasMore:false}}})
          }
          if (path === '/api/admin/me') return route.fulfill({ json: { ok: true, data: { admin: { username: '测试' } } } })
          if (path === prefix + 'api/checkin/summary') {
            if (url.searchParams.has('account')) {
              const row = summary.accounts.find(a => a.id === url.searchParams.get('account'))
              details++
              if (!row || details === 1) return route.fulfill({ status: 503, json: {} })
              return route.fulfill({ json: { ...summary, accounts: [{ ...row, history: [...row.history,
                { time: '2026-12-20T10:12:31+08:00', state: 'failed', message: '签到失败' }] }] } })
            }
            if (url.search !== '?latest=1') unexpected.push('首屏请求了全部日志')
            reads++
            await firstSummary
            return denied ? route.fulfill({ status: 403, json: {} }) : route.fulfill({ json: summary })
          }
          if (path === prefix + 'checkin') {
            forms++
            await firstForm
            return route.fulfill({ contentType: 'text/html', body: form(missing) })
          }
          if (path === prefix + 'static/workspace.css') return route.fulfill({ contentType: 'text/css', body: 'body { margin: 0 }' })
          if (path === '/api/workspace/activities-app/recharge/' && url.search === '?tab=tasks&panel=1') {
            return route.fulfill({ contentType: 'text/html', body: '<body data-workspace="recharge">测试记录</body>' })
          }
        }
      }
      unexpected.push(req.method() + ' ' + path)
      return route.abort()
    })
    await page.goto(base + '/v2/modules/cmcc-1?activity=checkin&link=test')
    await page.waitForURL(base + '/v2/activities/checkin')
    const rows = page.locator('.checkin-list > li')
    const lookup = page.getByLabel('搜索号码尾号')
    await lookup.waitFor()
    const filters = page.getByRole('group', { name: '筛选签到状态' })
    assert.deepEqual(await filters.locator('strong').allTextContents(), ['—','—','—','—'])
    assert.equal(await page.locator('.panel-skeleton, .ant-skeleton').count(), 0)
    assert.equal(await page.getByText(/暂无可用号码|没有匹配的号码|一键签到/).count(), 0)
    await lookup.fill('1001')
    releaseSummary()
    await rows.first().waitFor()
    assert.equal(await rows.count(), 2)
    assert.equal(await lookup.inputValue(), '1001')
    await lookup.clear()
    await rows.first().waitFor()
    assert.equal(reads, 1)
    const refreshed = page.waitForResponse(res => res.url().endsWith('/api/checkin/summary?latest=1'))
    await page.evaluate(() => {
      const channel = new BroadcastChannel('shared-app-accounts')
      channel.postMessage({ type: 'accounts-changed' })
      channel.close()
    })
    await refreshed
    assert.equal(reads, 2, '活动页收到共享账号更新后立即重读签到资格')
    await rows.first().waitFor()
    assert.equal(forms, 0)
    assert.equal(await rows.count(), 30)
    await rows.nth(2).getByText('工作台会话维护失败，需核对授权').waitFor()
    await rows.nth(3).getByText('活动认证连接失败，未提交签到').waitFor()
    await rows.nth(3).getByText('最近执行').waitFor()
    assert.equal(await page.locator('iframe').count(), 0)
    for (const i of [0, 2, 3, 5]) assert.equal(await rows.nth(i).getByText('一键签到').count(), 0)
    await page.getByRole('button', { name: /查看更多/ }).click()
    assert.equal(await rows.count(), 42)
    assert.equal(details, 0)
    await rows.first().getByText('签到日志').press('Enter')
    await page.locator('.ant-message').getByText('历史记录暂时不可用。').waitFor()
    await rows.first().getByText('重试').click()
    await rows.first().getByText('签到失败').waitFor()
    assert.equal(details, 2)
    await page.evaluate(() => scrollTo(0,0))
    await page.screenshot({ path: '/tmp/unified-checkin-' + width + '.png' })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await rows.nth(1).getByRole('button', { name: /一键签到/ }).press('Enter')
    await assertPendingFrame()
    releaseForm()
    const frame = page.frameLocator('iframe')
    try {
      await frame.locator('dialog[open]').waitFor()
    } catch (error) {
      console.error({ forms, unexpected, url: page.url(), panel: (await page.locator('.panel-page').innerText()).slice(0, 140),
        form: await page.locator('iframe').evaluateAll(nodes => nodes.map(n => [n.contentDocument?.documentElement.className,
          n.contentDocument?.querySelector('select')?.value, n.contentDocument?.body.innerText])) })
      throw error
    }
    assert.equal(await frame.locator('dialog span').innerText(), 'fixture-1')
    assert.equal(await frame.locator('.workspace-topbar:visible, h1:visible').count(), 0)
    await frame.getByText('取消').click()
    await rows.nth(41).waitFor()
    assert.equal(await rows.count(), 42)
    assert.equal(await page.locator('iframe').count(), 0)
    await rows.first().getByText('查看此尾号的执行日志').click()
    await page.getByRole('tab', {name:'执行日志',selected:true}).waitFor()
    await page.getByText('暂无匹配的执行日志').waitFor()
    assert.equal(await lookup.inputValue(), '1001')
    await page.getByRole('tab', {name:'今日签到'}).click()
    await rows.nth(41).waitFor()
    await page.getByRole('button', {name:'立即签到',exact:true}).click()
    await page.getByRole('menuitem', {name:'199****1001'}).click()
    await frame.locator('dialog[open]').waitFor()
    assert.equal(await frame.locator('dialog span').innerText(), 'fixture-1')
    await frame.getByText('取消').click()
    await rows.first().waitFor()
    for (const [name,key] of [['批量签到','batch'], ['配置自动任务','settings'], ['账号记录','records'], ['签到专属 AI 豆','beans']]) {
      await page.getByRole('button', {name, exact:true}).click()
      await frame.locator('dialog[open]').waitFor()
      assert.equal(await frame.locator('dialog span').innerText(), key)
      await frame.getByText('取消').click()
    }
    await page.getByRole('tab', {name:'任务与设置',selected:true}).waitFor()
    await page.reload()
    await frame.locator('select:enabled').waitFor()
    assert.equal(await frame.locator('dialog[open]').count(), 0)
    await page.getByRole('tab', {name:'今日签到'}).click()
    await rows.first().waitFor()
    missing = true
    await rows.nth(1).getByRole('button', { name: /一键签到/ }).click()
    await page.getByText(/当前号码状态已变化/).waitFor()
    assert.equal(await frame.locator('dialog[open]').count(), 0)
    await frame.getByText('计划记录').click()
    await page.waitForURL(base + '/v2/activities/recharge?tab=tasks')
    await page.frameLocator('iframe').getByText('测试记录').waitFor()
    await page.goto(base + '/v2/activities/checkin')
    await rows.first().waitFor()
    await page.goto(base + '/v2/activities/checkin?view=activity')
    await page.waitForURL(base + '/v2/activities/checkin')
    assert.equal(await page.getByRole('link', { name: '活动账号', exact: true }).count(), 0)
    await rows.first().waitFor()
    denied = true
    await page.getByRole('button', {name:'刷新面板'}).click()
    await page.getByText(/无法读取签到记录/).waitFor()
    assert.equal(await rows.count(), 0)
    assert.deepEqual(unexpected, [])
    await page.close()
    console.log(width + 'px 签到筛选、确认目标、取消与刷新、账号缺失、旧链接及权限回收通过')
  }
} finally { await browser.close() }
