import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { chromium } from 'playwright'

const base = process.env.WORKSPACE_TEST_BASE || 'http://127.0.0.1:4187'
assert.match(base, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/)
const folder = '/tmp/capp-nav-tests'
await fs.mkdir(folder, { recursive: true })
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const sleep = ms => new Promise(done => setTimeout(done, ms))
const results = [], unexpected = []
const data = {
  '/api/admin/me': { admin: { username: '本地测试' } },
  '/api/access-logs/page-view': {},
  '/api/accounts': { accounts: [] },
  '/api/tasks/list': { tasks: [], summary: { runningCount:0, todayFinishedTasks:0, todaySuccessfulItems:0 } },
  '/api/workspace/v1/number-pool': {numbers:[]},
  '/api/workspace/v1/lingxi/campaign': {plans:[], runs:[], notifications:[]},

  '/api/announcements/admin': { announcements: [] },
  '/api/tasks/schedules/list': { schedules: [] },
  '/api/workspace/v1/lingxi/conversations': { conversations: [] },
  '/api/workspace/v1/accounts': { accounts: [{ id: 'demo', phoneMasked: '138****0001', state: 'ready' }] },
  '/api/workspace/v1/lingxi/tasks': { tasks: [] },
  '/api/workspace/v1/status': { enabled: true, available: true, canManageCommands: true },
}
try {
  for (const width of [1440, 1024, 390, 320]) {
    const reduce = width === 320 || width === 1024
    const page = await browser.newPage({ viewport: { width, height: 840 }, reducedMotion: reduce ? 'reduce' : 'no-preference', serviceWorkers: 'block' })
    page.setDefaultTimeout(6500)
    let releaseSchedules, releaseAnnouncements
    let auth = true, offline = false, slow = false, documentMode = 'ok', readCount = 0
    page.on('pageerror', err => unexpected.push(err.message))
    await page.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url()), path = url.pathname
      if (url.origin !== base || (req.method() !== 'GET' && path !== '/api/access-logs/page-view')) {
        unexpected.push(path); return route.abort()
      }
      if (!path.startsWith('/api/')) {
        if (slow && /\/V2AutomationsPage(?:-[^/]+\.js|\.tsx)$/.test(path)) await sleep(330)
        return route.continue()
      }
      if (path === '/api/modules/cmcc-1/api/panel-agenda') return route.fulfill({json:{plans:[], missing:[]}})
      if (path === '/api/workspace/activities-app/recharge/api/plans') return route.fulfill({json:{plans:[],configured:true}})
      if (path === '/api/modules/cmcc-1/api/activity-account-counts') return route.fulfill({json:{total:0,available:0}})
      if (req.resourceType() === 'document' && (path.startsWith('/api/modules/cmcc-1/') || path.startsWith('/api/workspace/activities-app/'))) {
        const mode = documentMode
        await sleep(380)
        return route.fulfill({contentType:'text/html',body:mode === 'ok' ? '<body data-workspace="fixture">已加载</body>' : '<body>不可用</body>'})
      }
      if (offline && path.startsWith('/api/workspace/')) unexpected.push('未通过权限检查即加载工作台')
      if (!data[path]) { unexpected.push(path); return route.abort() }
      if (path === '/api/admin/me' && slow) {
        readCount++
        await sleep(210)
        if (offline) return route.fulfill({status:503,json:{ok:false}})
        if (!auth) return route.fulfill({status:401,json:{ok:false}})
      }
      if (path === '/api/workspace/v1/status') {
        if (!auth) return route.fulfill({status:403,json:{ok:false}})
        await sleep(300)
      }
      if (slow && path === '/api/tasks/schedules/list') await new Promise(resolve => { releaseSchedules = resolve })
      if (slow && path === '/api/announcements/admin') await new Promise(resolve => { releaseAnnouncements = resolve })
      return route.fulfill({json:{ok:true,data:data[path]}})
    })
    const button = name => page.getByRole('button',{name,exact:true})
    async function menu(name, activity = false) {
      if (width < 992) {
        await page.locator('.ant-drawer-mask:visible').waitFor({state:'hidden'})
        await button('打开导航').click()
      }
      const nav = page.locator(width < 992 ? '.ant-drawer' : '.panel-desktop-sidebar')
        .getByRole('navigation',{name:'V2 管理导航'}).filter({visible:true})
      if (activity) {
        const toggle = nav.getByRole('button',{name:'活动中心',exact:true})
        if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
        await nav.getByRole('region',{name:'活动目录'}).getByRole('link',{name,exact:true}).click()
      } else await nav.getByRole('link',{name,exact:true}).click()
    }
    const pending = page.locator('.panel-frame-pending iframe[aria-busy=true]')
    const schedule = page.locator('.job-automations[aria-busy=true]')
    await page.goto(base + '/v2')
    await page.locator('.desk-metrics').waitFor()
    await page.waitForLoadState('networkidle')
    slow = true
    await page.evaluate(() => {
      const shell = document.querySelector('.panel-app')
      const bars = document.querySelector('.panel-topbar')
      const stats = window.sample = {frames:0, missing:0, missingRoutes:{}, skeleton:0, navigationMotion:0, reverseMotion:0, overscroll:0}
      function tick() {
        stats.frames++
        const panel = document.querySelector('.panel-page')
        if (!shell.isConnected || !bars.isConnected || !panel || panel.offsetHeight < 10 || getComputedStyle(panel).visibility === 'hidden') {
          stats.missing++
          const key = location.pathname + ' ' + (panel?.offsetHeight ?? 'absent')
          stats.missingRoutes[key] = (stats.missingRoutes[key] || 0) + 1
        }
        if (document.querySelector('.panel-skeleton,.ant-skeleton,.panel-page .animate-pulse')) stats.skeleton++
        if (document.documentElement.scrollWidth > innerWidth) stats.overscroll++
        for (const animation of panel?.getAnimations() ?? []) {
          const from = animation.effect.getKeyframes()[0]?.transform ?? ''
          if (from.includes('translateX(')) stats.navigationMotion++
          if (from.includes('translateX(-')) stats.reverseMotion++
        }
        window.frameId = requestAnimationFrame(tick)
      }
      tick()
    })
    await menu('灵犀对话')
    await page.getByLabel('对话消息').waitFor()
    if (width < 992) await page.locator('.ant-drawer-mask:visible').waitFor({state:'hidden'})
    await page.screenshot({path:folder + '/' + width + '-chat.png'})
    await page.getByLabel('对话消息').waitFor()
    assert.equal(readCount, 1, '跨工作台只做一次权限检查')
    const views = page.getByRole('navigation', { name: '灵犀对话视图' })
    const source = page.getByRole('combobox', { name: '账号来源' })
    const draft = page.getByLabel('对话消息')
    await draft.fill('保留未发送的草稿')
    for (const [tab, text] of [['定时发送', '暂无发送计划'], ['对话记录', '暂无对话记录']]) {
      await views.getByRole('link', { name: tab }).click()
      await page.getByText(text, { exact: true }).waitFor()
      await views.getByRole('link', { name: '即时对话' }).click()
      await draft.waitFor()
      assert.equal(await draft.inputValue(), '保留未发送的草稿', '切换到' + tab + '后返回即时对话仍应保留草稿')
    }
    for (const [tab, path, original] of [['即时对话', 'lingxi', draft], ['定时发送', 'lingxi/tasks', page.getByLabel('发送口令')]]) {
      await views.getByRole('link', { name: tab }).click()
      await original.waitFor()
      assert.equal(await source.count(), 0, path + ' 不再切换账号来源')
      assert.equal(await page.locator('option[value="@shared"]').count(), 0)
      assert.equal(await page.locator('.panel-page iframe').count(), 0)
    }
    assert.equal(readCount, 1, '切换工作台视图不重复检查权限')
    await menu('自动化计划')
    await schedule.waitFor()
    await page.getByRole('group',{name:'筛选计划状态'}).waitFor()
    const query = page.getByLabel('搜索计划、任务或时间')
    await query.fill('保留筛选条件')
    assert.equal(await page.getByText('尚未创建自动化计划').count(),0)
    assert.equal(await schedule.locator('table').count()>0,true)
    await page.waitForTimeout(250)
    await page.screenshot({path:folder+'/'+width+'-waiting.png'})
    const slides = () => page.evaluate(() => window.sample.navigationMotion)
    const beforeFill = await slides()
    assert.ok(releaseSchedules)
    releaseSchedules()
    releaseSchedules = undefined
    await page.getByText('尚未创建自动化计划').waitFor()
    assert.equal(await query.inputValue(),'保留筛选条件')
    const refresh = page.waitForRequest('**/api/tasks/schedules/list*')
    await button('刷新面板').click()
    await refresh
    await schedule.waitFor()
    assert.ok(releaseSchedules)
    releaseSchedules()
    releaseSchedules = undefined
    await page.getByText('尚未创建自动化计划').waitFor()
    assert.equal(await query.inputValue(),'保留筛选条件')
    await page.waitForTimeout(120)
    assert.equal(await slides(), beforeFill, '数据回填和刷新不重复滑动')
    await menu('公告管理')
    await page.locator('.panel-announcements [aria-busy=true]').waitFor({state:'attached'})
    await button('新建公告').waitFor()
    await page.getByRole('button', {name:/^待发布/}).waitFor()
    if (width === 1440) await page.locator('.panel-announcement-header').waitFor()
    assert.equal(await page.getByText('还没有公告').count(),0)
    await page.waitForTimeout(250)
    assert.ok(releaseAnnouncements)
    releaseAnnouncements()
    await page.getByText('还没有公告').waitFor()
    slow = false
    await page.goBack()
    await query.waitFor()
    await page.waitForTimeout(240)
    slow = true
    await menu('活动概览', true)
    await page.locator('.catalog').getByRole('region',{name:'今日进度'}).waitFor()
    await menu('灵犀福利官', true)
    await pending.waitFor()
    await page.locator('.panel-frame-ready iframe:visible').waitFor()
    documentMode = 'bad'
    await button('刷新面板').click()
    await page.getByRole('alert').filter({hasText:'模块未能打开'}).waitFor()
    documentMode = 'ok'
    await button('重试').click()
    await page.locator('.panel-frame-ready iframe:visible').waitFor()
    await menu('周三充值日 · 话费券', true)
    await pending.waitFor()
    await page.locator('.panel-frame-ready iframe:visible').waitFor()
    assert.equal(new URL(await page.locator('.panel-frame-ready iframe').getAttribute('src'), base).pathname, '/api/workspace/activities-app/recharge/')
    const check = page.waitForRequest('**/api/admin/me')
    await menu('灵犀对话')
    await check
    slow = false
    await menu('工作概览')
    slow = true
    await page.locator('.desk-metrics').waitFor()
    await page.waitForTimeout(550)
    assert.equal(await page.locator('.panel-topbar h1').innerText(),'工作概览')
    assert.equal(await page.locator('.panel-skeleton:visible').count(),0)
    offline = true
    await menu('灵犀对话')
    await page.getByRole('alert').filter({hasText:'暂时无法确认访问权限'}).waitFor()
    assert.equal(await page.getByLabel('对话消息').count(),0)
    offline = false
    await button('重新检查权限').click()
    await page.getByLabel('对话消息').waitFor()
    slow = false
    await menu('工作概览')
    await page.locator('.desk-metrics').waitFor()
    slow = true
    const stats = await page.evaluate(() => {
      cancelAnimationFrame(window.frameId)
      return {...window.sample, overflow:document.documentElement.scrollWidth>innerWidth}
    })
    results.push({width, reduce, ...stats})
    console.log(results.at(-1))
    assert.equal(stats.missing,0)
    assert.equal(stats.skeleton,0)
    assert.equal(stats.overscroll,0)
    assert.equal(stats.reverseMotion > 0,!reduce)
    assert.equal(stats.navigationMotion > 0,!reduce)
    assert.equal(stats.overflow,false)
    auth = false
    await menu('灵犀对话')
    await page.getByRole('heading',{ name:'没有移动工作台入口权限' }).waitFor()
    assert.equal(await page.locator('.panel-app').count(),0)
    await page.close()
  }
  assert.deepEqual(unexpected,[])
} finally {
  await browser.close()
  await fs.writeFile(folder + '/motion.json',JSON.stringify({results,unexpected},null,2))
}
