import express from 'express'
import { moduleRouter, modulePrefix } from '../../api/routes/cmccModule.ts'
import { chromium } from 'playwright'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs'
import assert from 'node:assert/strict'

const [port,key] = JSON.parse(fs.readFileSync(0, 'utf8'))
const dist = path.resolve(process.env.PANEL_DIST || 'dist')
const fixtureKey = randomUUID()
const app = express()
app.use((req,res,next) => req.get('x-test') === fixtureKey ? next() : res.sendStatus(403))
app.use(modulePrefix, moduleRouter(async () => ({ id:'fixture',role:'super_admin',username:'admin' }), {port,key}))
let source = []
app.get('/api/workspace/v1/number-pool', (_req,res) => res.json({ok:true,data:{numbers:source}}))
app.get('/api/workspace/v1/accounts', (_req,res) => res.json({ok:true,data:{accounts:source.flatMap(n =>
  n.sources.map(s => ({...s,phoneMasked:n.phoneMasked,credentialKind:s.kind,source:s.kind==='sms'?'sms':'snapshot'})))}}))
app.get('/api/workspace/activities-app/integration/number-activities', (_req,res) =>
  res.json({actions:[{accountId:'sms-one',slug:'checkin',at:1796781600,httpStatus:200}]}))
app.use('/api',(req,res) => res.json({ ok:true, data:{ admin:{username:'admin',role:'super_admin'}, available:true,enabled:true,accounts:[], conversations:[], tasks:[], schedules:[] } }))
app.use(express.static(dist))
app.use((req,res) => res.sendFile(path.join(dist,'index.html')))
const server = app.listen(0,'127.0.0.1')
await new Promise(resolve => server.once('listening',resolve))
const base = 'http://127.0.0.1:' + server.address().port
const browser = await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'})
try {
  for (const width of [1440,1024,390,320]) {
    const page = await browser.newPage({viewport:{width,height:900}})
    page.setDefaultTimeout(6000)
    const errors = []
    const channelWrites = []
    page.on('request', req => {
      if (req.url().includes('/api/checkin-') && req.method() !== 'GET') channelWrites.push(req.method())
    })
    await page.route('**/*',route => {
      const req = route.request()
      if (!req.url().startsWith(base+'/')) return route.abort()
      if (req.url().startsWith(base+modulePrefix) && /\.(css|m?js|svg|png|ico)$/.test(new URL(req.url()).pathname)) {
        errors.push('Public static route: ' + req.url())
        return route.fulfill({status:404,body:'Not found'})
      }
      if (req.url().startsWith(base+modulePrefix) && req.method() !== 'GET' &&
          !req.url().endsWith('/api/lingxi-welfare/settings')) return route.abort()
      return route.continue({headers:{...req.headers(),'x-test':fixtureKey}})
    })
    page.on('pageerror',e => errors.push(e.message))
    page.on('response',r => { if(r.status()>=400) errors.push(r.status()+' '+r.url()) })
    if (width === 390) {
      await page.route('**/api/admin/me', route => route.fulfill({json:{ok:false}}))
      await page.goto(base+'/v2/modules/accounts')
      await page.waitForURL(base+'/admin-login?next=%2Fv2%2Fmodules%2Faccounts')
      await page.unroute('**/api/admin/me')
    }
    await page.goto(base+'/v2/modules/cmcc-1',{waitUntil:'networkidle'})
    const frame = page.frameLocator('iframe.panel-activity-frame')
    for (const name of ['home','lingxi-welfare']) {
      if (name !== 'home') {
        if (width < 992) await page.getByRole('button',{name:'打开导航',exact:true}).click()
        await page.locator('.panel-navigation:visible').getByRole('link',{name:'灵犀福利官',exact:true}).click()
        await page.locator('.ant-drawer-mask:visible').waitFor({state:'hidden'})
      }
      assert.equal(await page.locator('.workspace-navigation,.panel-live-state').count(),0)
      await frame.locator('body[data-workspace="'+name+'"] .workspace-menu').waitFor()
      await frame.locator(name==='home'?'#overview-account-count':'#lw-today-pill').filter({hasText:/\d/}).waitFor()
      source = [
        {id:'one',phoneMasked:'199****0001',sources:[
          {id:'har-one',kind:'mobile_cache',state:'ready',verifiedAt:'2026-12-12T01:00:00Z'},
          {id:'sms-one',kind:'sms',state:'app_ready'}]},
        {id:'two',phoneMasked:'199****0002',sources:[{id:'sms-two',kind:'sms',state:'ready'}]},
      ]
      await page.getByRole('button',{name:'号码池'}).click()
      const drawer = page.getByRole('dialog')
      await drawer.getByText('共 2 个号码').waitFor()
      assert.equal(await drawer.getByText('199****0001').count(),1)
      assert.equal(await drawer.getByText('199****0002').count(),1)
      assert.equal(await drawer.getByText('App 验证码').count(),2)
      assert.equal(await drawer.getByRole('link',{name:/HAR 导入/}).getAttribute('href'),'/v2/workspace/accounts?account=har-one')
      await page.screenshot({animations:'disabled',path:'/tmp/pool-'+name+width+'.png'})
      source[0].sources[0].state = 'login_required'
      await drawer.getByRole('button',{name:'刷新号码池'}).click()
      await drawer.getByText('需重新登录').waitFor()
      source = []
      await drawer.getByRole('button',{name:'刷新号码池'}).click()
      await drawer.getByText('暂无已接入号码').waitFor()
      await page.keyboard.press('Escape')
      await drawer.waitFor({state:'hidden'})
      await page.mouse.move(0,0)
      await page.locator('.panel-pool-button').blur()
      await page.screenshot({path:'/tmp/panel-'+name+width+'.png'})
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
      assert.ok(await frame.locator('body').evaluate(el => el.ownerDocument.documentElement.scrollWidth<=el.clientWidth))
      assert.equal(await frame.locator('.workspace-nav').isVisible(),false)
      await frame.locator('.workspace-menu').click()
      await frame.locator('.workspace-nav').waitFor()
      await frame.locator('.workspace-nav-close').click()
      await frame.locator('.workspace-nav').waitFor({state:'hidden'})
      if(name==='home'){
        await frame.locator('.panel-module-tools').getByText('工作台授权 34 / 34 可用').waitFor()
        assert.equal(await frame.locator('.feature-grid a:visible').count(),9)
        assert.ok(await frame.locator('#home-accounts').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
        assert.equal(await frame.locator('.panel-module-tools a').last().getAttribute('target'),'_blank')
        assert.equal(await frame.locator('.dashboard-heading h1:visible').count(),0)
        const stats = await frame.locator('.dashboard-stats').boundingBox()
        const tasks = await frame.locator('.dashboard-task-panel').boundingBox()
        console.log(width,'stats',stats.y,'tasks',tasks.y)
        assert.ok(stats.y <= 100 && tasks.y < 700)
        await frame.locator('.dashboard-heading-actions a').first().click()
        await frame.locator('body[data-workspace="accounts"]').waitFor()
        await page.getByRole('button',{name:'返回工作台',exact:true}).click()
        await frame.locator('.panel-module-tools a').first().waitFor()
      } else {
        await frame.getByRole('link',{name:'管理账号，工作台授权 34 / 34 可用'}).waitFor()
        const more = await frame.locator('.workspace-menu').boundingBox()
        const open = await frame.getByRole('link',{name:'在新窗口打开模块'}).boundingBox()
        assert.ok(Math.abs(more.y-open.y)<10, '福利官工具应在同一行')
        await frame.getByRole('link',{name:/^管理账号，/}).click()
        await page.getByRole('heading',{name:'号码状态与活动'}).waitFor()
        const summary = page.getByRole('region',{name:'工作台活动授权'})
        await summary.getByText(/1 个需微信渠道短信授权/).waitFor()
        await summary.locator('summary').click()
        assert.equal(await summary.getByRole('listitem').count(),12)
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
        await page.screenshot({path:'/tmp/actqa/overview-'+width+'.png'})
        await summary.getByRole('link',{name:'微信渠道签到独立授权'}).click()
        await frame.getByRole('button',{name:'短信授权',exact:true}).click()
        await frame.locator('#web-checkin-login[open]').waitFor()
        await frame.getByRole('button',{name:'获取验证码',exact:true}).waitFor()
        assert.equal(await frame.locator('#web-checkin-filter').inputValue(),'login')
        assert.equal(await frame.locator('#web-checkin-accounts tr').count(),1)
        await page.screenshot({path:'/tmp/actqa/channel-'+width+'.png'})
        assert.deepEqual(channelWrites,[])
        await frame.locator('#web-checkin-login').getByRole('button',{name:'取消'}).click()
        await page.getByRole('link',{name:'管理账号',exact:true}).click()
        await page.route('**/api/member-benefits/status?*', route => route.fulfill({
          json: { members: [{name:'合成会员',benefits:[],url:'#'}], products:[] }
        }))
        const list = page.waitForResponse(r => r.url().endsWith('/api/activity-accounts'), {timeout:6000})
        await summary.locator('summary').click()
        await summary.getByRole('link',{name:'会员领取查看详情'}).click()
        assert.equal((await list).status(),200)
        await frame.getByText('已查到 1 项会员。').waitFor()
        assert.equal(await frame.locator('.member-account').count(),34)
        await page.getByRole('link',{name:'管理账号',exact:true}).click()
        await page.locator('.module-account-actions').getByText('工作台授权').click()
        await frame.locator('#btn-open-har').click()
        await frame.locator('#har-panel').waitFor()
        await frame.locator('#btn-open-sms').click()
        await frame.locator('#sms-panel').waitFor()
        await frame.locator('#har-panel').waitFor({state:'hidden'})
        await page.screenshot({path:'/tmp/center-'+width+'.png'})
        assert.ok(await frame.locator('body').evaluate(el => el.ownerDocument.documentElement.scrollWidth<=el.clientWidth))
        await page.getByText('去福利官选号').click()
        await frame.getByRole('button',{name:'选择参与号码'}).click()
        await frame.getByRole('tab',{name:'打卡记录',exact:true}).click()
        assert.equal(await frame.locator('.lw-acc-row:visible').count(),8)
        await frame.getByRole('button',{name:'下一页',exact:true}).click()
        await frame.getByRole('searchbox',{name:'搜索福利官号码'}).fill('0033')
        assert.equal(await frame.locator('.lw-acc-row:visible').count(),1)
        await frame.getByRole('searchbox',{name:'搜索福利官号码'}).fill('no-match')
        assert.equal(await frame.locator('.lw-acc-row:visible').count(),0)
        await frame.getByText('没有匹配的记录',{exact:true}).waitFor()
        await frame.getByRole('searchbox',{name:'搜索福利官号码'}).fill('')
        await frame.getByRole('tab',{name:'执行日志',exact:true}).click()
        await frame.locator('#lw-log-box').waitFor()
        await page.screenshot({path:'/tmp/welfare-log-'+width+'.png'})
        await frame.getByRole('tab',{name:'参与与计划',exact:true}).click()
        await frame.locator('#lw-account-chips .lw-chip').first().waitFor()
        await frame.locator('#lw-select-none').click()
        await frame.locator('#lw-account-chips .lw-chip:enabled').first().click()
        const chosen = await frame.locator('.lw-chip.selected').getAttribute('data-id')
        await frame.locator('#lw-auto-time').fill('09:17')
        const saved = page.waitForResponse(r=>r.url().endsWith('/lingxi-welfare/settings'))
        await frame.locator('#lw-save-settings').click()
        assert.equal((await saved).status(),200)
        await page.reload({waitUntil:'networkidle'})
        assert.equal(await frame.locator('#lw-auto-time').inputValue(),'09:17')
        assert.equal(await frame.locator('.lw-chip.selected').getAttribute('data-id'),chosen)
        await page.screenshot({path:'/tmp/redesign-welfare-'+width+'.png'})
        await frame.getByRole('tab',{name:'打卡记录',exact:true}).click()
        await page.screenshot({path:'/tmp/redesign-welfare-records-'+width+'.png'})
        await frame.getByRole('button',{name:'选择参与号码'}).click()
        await frame.getByRole('tab',{name:'参与与计划',exact:true}).waitFor()
        assert.equal(await frame.getByRole('tab',{name:'参与与计划',exact:true}).getAttribute('aria-selected'),'true')
      }
    }
    source = [{id:'one',phoneMasked:'199****0001',health:'valid',lingxi:'valid',welfare:'unconfirmed',recharge:'login_required',activities:[
      {name:'灵犀口令',state:'completed',at:'2026-12-12T01:00:00Z'}],sources:[
      {id:'har-one',kind:'mobile_cache',state:'ready',health:'valid',checkedAt:'2026-12-12T01:00:00Z'},
      {id:'sms-one',kind:'sms',state:'ready',health:'login_required'}]},
      {id:'two',phoneMasked:'199****0002',health:'login_required',sources:[{id:'sms-two',kind:'sms',state:'login_required',health:'login_required'}]}]
    await page.getByRole('button',{name:'号码池'}).click()
    await page.getByRole('dialog').getByRole('link',{name:/App 验证码/}).first().click()
    await page.locator('main div[aria-current="true"]').filter({hasText:'App 验证码'}).waitFor()
    await page.getByRole('button',{name:'号码池'}).click()
    await page.getByRole('dialog').getByRole('link',{name:/HAR 导入/}).click()
    await page.locator('main div[aria-current="true"]').filter({hasText:'HAR 导入'}).waitFor()
    const directory = page.locator('.number-directory')
    await directory.getByText(/灵犀口令 · 已完成/).waitFor()
    await directory.getByText(/有请求记录/).waitFor()
    for (const label of ['灵犀口令 · 有效','福利官 · 待确认','周三充值日 · 失效']) await directory.getByText(label,{exact:true}).waitFor()
    await page.screenshot({path:'/tmp/directory-'+width+'.png',animations:'disabled'})
    await directory.getByRole('button',{name:'失效 1'}).click()
    assert.equal(await directory.locator('article').count(),1)
    await directory.getByText('199****0002').waitFor()
    await directory.getByRole('button',{name:'全部 2'}).click()
    await directory.getByLabel('查找号码').fill('0001')
    assert.equal(await directory.locator('article').count(),1)
    await page.getByRole('button',{name:'登录 / HAR 导入'}).click()
    await page.getByRole('heading',{name:'短信登录'}).waitFor()
    await page.getByRole('heading',{name:'手机缓存 HAR 导入'}).waitFor()
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
    assert.deepEqual(errors,[])
    await page.close()
    console.log(width,'panel PASS')
  }
} finally {
  await browser.close()
  server.close()
}
