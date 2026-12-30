import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const base = process.env.WORKSPACE_TEST_BASE || 'http://127.0.0.1:4193'
assert.match(base, /^http:\/\/(localhost|127\.0\.0\.1):\d+$/)
const legacy = '/api/workspace/activities-app/'
const moduleRoot = '/api/modules/cmcc-1/'
const ledger = '/v2/workspace/activities'
const common = { slug: 'checkin', title: '签到有礼', phoneMasked: '199****0001', taskKind: '签到', time: '08:00', conflict: true, enabled: true }
const plans = [
  { ...common, id: 'old', channel: 'activities' },
  { ...common, id: 'new', channel: 'modules' },
  { ...common, id: 'sms', slug: 'lingxi-tasks', title: '灵犀定时发送', taskKind: '定时发送', days: [3], channel: 'modules', conflict: false },
]
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 880 }, serviceWorkers: 'block', reducedMotion: 'reduce' })
    page.setDefaultTimeout(5500)
    let unavailable = true
    const unexpected = [], frames = []
    page.on('pageerror', e => unexpected.push(e.message))
    await page.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url()), path = url.pathname
      if (url.origin !== base) return route.abort()
      const ok = data => route.fulfill({json:{ok:true,data}})
      if (path === '/api/access-logs/page-view') return ok({})
      if (request.method() === 'GET') {
        if (!path.startsWith('/api/')) return route.continue()
        if (path === '/api/admin/me') return ok({admin:{username:'合成管理员'}})
        if (path === '/api/workspace/v1/status') return ok({enabled:true, available:true, canManageCommands:true})
        if (path === '/api/workspace/v1/number-pool') return ok({numbers:[
          {id:'old-sms', phoneMasked:'199****0001', removalVersion:'v1',sources:[{kind:'sms',health:'valid'}]},
          {id:'linked', phoneMasked:'199****0001', removalVersion:'v2',sources:[{kind:'sms',health:'valid'},{kind:'module'}]},
        ]})
        if (path === '/api/workspace/v1/activity-ledger') {
          assert.equal(request.headers()['x-workspace-client'],'1')
          const slug = url.searchParams.get('slug'), index = Number(url.searchParams.get('page') || 1)
          const rows = plans.filter(p => !slug || p.slug === slug)
          return ok({plans:rows, page:index, hasMore:index === 1, unavailable:unavailable ? ['活动工作台'] : [],
            records:rows.map(p => ({...p,enabled:undefined,at:'2026-12-29T16:00:01Z', state:'failed', detail:'合成回执' + index}))})
        }
        if (path === legacy + 'integration/status') return route.fulfill({json:{revision:'demo',accounts:[],background:true}})
        if (path === legacy + 'integration/logs') return route.fulfill({json:{logs:[]}})
        if (path === moduleRoot + 'api/activity-account-counts') return route.fulfill({json:{available:2,total:3}})
        if (path === moduleRoot + 'api/checkin/summary') return route.fulfill({json:{day:'2026-12-30',server_time:'2026-12-30T10:00:00+08:00',accounts:[]}})
        if (request.resourceType() === 'document' && (path.startsWith(moduleRoot) || path.startsWith(legacy))) {
          frames.push(path)
          assert.equal(url.searchParams.has('planRef'),false)
          return route.fulfill({contentType:'text/html', body:'<body data-workspace="fixture"><main>模拟活动</main></body>'})
        }
      }
      unexpected.push(request.method() + ' ' + path)
      return route.abort()
    })
    const checkWidth = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth).then(ok=>assert.ok(ok, page.url()))
    const visit = path => page.goto(base + '/v2/' + path)
    const hub = page.getByRole('region',{name:'活动计划与记录'})
    await page.goto(base + ledger)
    await page.locator('.ant-message').getByText(/当前列表不完整/).waitFor()
    unavailable = false
    await hub.getByRole('button',{name:'重试'}).click()
    await hub.getByRole('button',{name:'重试'}).waitFor({state:'detached'})
    await hub.getByText('每周三 08:00',{exact:false}).waitFor()
    await hub.getByText('只看重叠').click()
    assert.equal(await hub.locator('li').count(),2)
    await checkWidth()
    await hub.getByText('显示全部').click()
    await hub.getByLabel('按活动筛选').selectOption('checkin')
    await hub.getByRole('button',{name:'执行记录'}).click()
    await hub.getByText('合成回执1').first().waitFor()
    assert.equal(await hub.locator('li').count(),2)
    await hub.getByRole('button',{name:'下一页'}).click()
    await hub.getByText('合成回执2').first().waitFor()
    await hub.getByLabel('筛选本页记录').fill('5555')
    await hub.getByText('本页没有匹配项').waitFor()
    await hub.getByRole('button',{name:/定时计划/}).click()
    await hub.getByRole('link',{name:/^管理签到有礼/}).first().click()
    await page.frameLocator('iframe').getByText('模拟活动').waitFor()
    assert.equal(frames.at(-1),legacy+'checkin')
    await page.getByText('返回活动计划').click()
    await hub.getByRole('link',{name:/^管理签到有礼/}).last().click()
    await page.frameLocator('iframe').getByText('模拟活动').waitFor()
    assert.equal(frames.at(-1),moduleRoot+'checkin')
    await visit('activities/recharge?planRef=old')
    await page.getByText('此计划已变更或不可用').waitFor()
    assert.equal(await page.locator('iframe').count(),0)
    for (const [path,expected] of [
      ['activities/star-day?view=activity', moduleRoot+'star-day'],
      ['activities/wechat-checkin?view=shared&authorize=1',moduleRoot+'checkin/wechat'],
      ['activities/net-age',moduleRoot+'net-age'], ['activities/seven-day',moduleRoot+'seven-day'],
      ['activities/member-benefits',moduleRoot+'member-benefits'], ['modules/lingxi-welfare',moduleRoot+'lingxi-welfare'],
      ['activities/information',moduleRoot+'information'], ['activities/native-group',moduleRoot+'native-group'],
      ['activities/platforms',legacy+'platforms'], ['activities/platforms?section=packages',moduleRoot+'platforms'],
      ['modules/cmcc-1?activity=recharge&tab=tasks',legacy+'recharge/'], ['activities/coupons?view=shared',legacy+'coupons'],
      ['activities/monthly-coupon',legacy+'monthly-coupon'],['activities/daily-gold',legacy+'daily-gold'],
      ['activities/mobile-rights', legacy+'mobile-rights'],['workspace/lingxi/tasks?planRef=sms',moduleRoot+'lingxi/tasks'],
    ]) {
      const before = frames.length
      await visit(path)
      await page.frameLocator('iframe').getByText('模拟活动').waitFor()
      assert.deepEqual(frames.slice(before),[expected], path)
      assert.equal(await page.getByRole('combobox',{name:'账号来源'}).count(),0)
      if (path === 'modules/lingxi-welfare') {
        await page.getByRole('button', {name:'待同步 1'}).click()
        assert.equal(await page.getByRole('link',{name:'199****0001'}).getAttribute('href'),'/v2/modules/accounts?number=old-sms')
      }
      await checkWidth()
    }
    assert.deepEqual(unexpected, [])
    console.log(width, '16 条路由、重叠计划、逐号记录、分页筛选、旧计划管理及服务降级通过，未写业务接口')
    await page.close()
  }
} finally { await browser.close() }
