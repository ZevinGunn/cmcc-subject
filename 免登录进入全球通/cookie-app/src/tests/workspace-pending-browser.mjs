import assert from 'node:assert/strict'
import { chromium } from 'playwright'

// 挂起独立的读取请求，所有接口均在浏览器拦截，业务写入直接使验收失败。
const base = process.env.WORKSPACE_TEST_BASE || 'http://127.0.0.1:4187'
assert.match(base, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/)
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const accounts = [{id:'one',phoneMasked:'138****0001',state:'ready'}, {id:'two',phoneMasked:'138****0002',state:'ready'}]
const settings = {name:'未开始的计划',enabled:true,weekdays:[2,4],accountIds:['one'],startTime:'09:50:00.000',endTime:'09:50:05.000',burstCount:1}
const stamp = '2026-12-24T10:00:00+08:00'
const fixtures = {
  '/api/admin/me': {admin:{username:'测试管理员'}},
  '/api/access-logs/page-view': {},
  '/accounts': {accounts},
  '/candidate-accounts': {accounts:[]},
  '/lingxi/campaign/accounts': {checkedAt:stamp, numbers:accounts.map(a=>({
    phoneMasked:a.phoneMasked, sources:[{id:a.id, credentialKind:'sms', revision:1, eligible:true, reason:null, canVerify:false}],
  }))},
  '/lingxi/conversations': {conversations:[{id:'c1',accountId:'one',updatedAt:stamp}]},
  '/lingxi/conversations/c1/messages': {messages:[{id:'m1',conversationId:'c1',input:'只属于第一个账号',output:'合成答复',state:'completed',createdAt:stamp}]},
  '/lingxi/tasks': {tasks:[]},
  '/lingxi/campaign': {settings,phrase:{message:'合成口令',date:'2026-12-24'},serverTime:stamp,pagedHistory:true,notificationsEnabled:true,tasks:[],runs:[],notifications:[]},
  '/cloud-drive': {revision:'fixture',accounts:[],activities:[]},
  '/api/modules/cmcc-1/api/activity-availability': {available:2,total:2,activities:{}},
}
try {
  for (const width of [1440,390,320]) {
    const page = await browser.newPage({viewport:{width,height:900},serviceWorkers:'block'})
    page.setDefaultTimeout(10000)
    const issues = [], calls = [], gates = new Map()
    let allowed = true
    const pause = path => {
      let unlock
      gates.set(path,new Promise(resolve=>{unlock=resolve}))
      return () => { gates.delete(path); unlock() }
    }
    page.on('pageerror',e=>issues.push(e.message))
    await page.route('**/*',async route=>{
      const req=route.request(), url=new URL(req.url())
      if(url.origin!==base) return route.abort()
      if(!url.pathname.startsWith('/api/')) return route.continue()
      const path=url.pathname.replace(/^\/api\/workspace\/v1/,'')
      calls.push(path)
      const payload=path==='/status'?{enabled:true,available:true,canManageCommands:allowed}:fixtures[path]
      if(!payload || (req.method()!=='GET' && path!=='/api/access-logs/page-view')) {
        issues.push(req.method()+' '+path)
        return route.abort()
      }
      await gates.get(path)
      return route.fulfill({json:path.startsWith('/api/modules/')?payload:{ok:true,data:payload}})
    })
    const visit = async path => {
      calls.length=0
      await page.goto(base+'/v2/'+path,{waitUntil:'domcontentloaded'})
    }
    const button = name=>page.getByRole('button',{name,exact:true})
    const input = label=>page.getByLabel(label,{exact:true})
    const waitEnabled = label=>page.waitForFunction(name=>!document.querySelector('[aria-label="'+name+'"]')?.matches(':disabled')&&!!document.querySelector('[aria-label="'+name+'"]'),label)
    const layout = async () => {
      assert.equal(await page.locator('.panel-page .panel-skeleton').count(),0)
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
    }

    const auth = pause('/status'), summary = pause('/lingxi/campaign'), numbers = pause('/accounts')
    await visit('workspace/commands')
    const add=button('新增计划')
    await add.waitFor()
    assert.equal(await page.locator('.command-plans thead').count(),1)
    assert.ok(await add.isDisabled())
    const top=(await add.boundingBox()).y
    assert.ok(!calls.includes('/lingxi/campaign') && !calls.includes('/accounts'))
    await page.evaluate(() => {
      window.localSlides = []
      const original = Element.prototype.animate
      Element.prototype.animate = function(frames, options) {
        if (options?.id === 'panel-slide' && options.duration === 170) window.localSlides.push(frames[0].transform)
        return original.call(this, frames, options)
      }
    })
    await page.getByRole('tab',{name:'执行记录'}).click()
    await input('搜索执行号码').waitFor()
    assert.ok(!calls.includes('/lingxi/campaign'))
    await page.getByRole('tab',{name:'口令与状态'}).click()
    await page.waitForFunction(() => window.localSlides.length >= 2)
    assert.deepEqual(await page.evaluate(()=>window.localSlides.map(x=>x.includes('translateX(-'))), [false,true])
    await layout()
    auth()
    await page.waitForRequest(r=>r.url().includes('/lingxi/campaign?view=summary'))
    assert.ok(await add.isDisabled())
    summary()
    const edit=button('编辑 未开始的计划')
    await edit.waitFor()
    assert.ok(await edit.isDisabled() && await button('一键测试 未开始的计划').isDisabled())
    numbers()
    await waitEnabled('编辑 未开始的计划')
    assert.ok(Math.abs((await add.boundingBox()).y-top)<2,'表格填入后新增计划不能移位')
    await layout()

    const holdChat=pause('/accounts'), releaseMessage=pause('/lingxi/conversations/c1/messages')
    await visit('workspace/lingxi?account=one&conversation=c1')
    const draft=input('对话消息')
    await draft.waitFor()
    assert.ok(await draft.isDisabled() && await button('发送').isDisabled())
    await layout()
    const awaiting = page.waitForRequest(r=>r.url().endsWith('/c1/messages'))
    holdChat()
    await awaiting
    await input('工作台账号').selectOption('two')
    await draft.fill('仅第二个账号')
    releaseMessage()
    await page.waitForTimeout(120)
    assert.equal(await page.getByText('只属于第一个账号',{exact:true}).count(),0)
    assert.equal(await draft.inputValue(),'仅第二个账号')
    await page.goBack()
    await page.getByText('只属于第一个账号',{exact:true}).waitFor()
    assert.equal(await draft.inputValue(),'')
    await page.goForward()
    await page.waitForFunction(()=>document.querySelector('[aria-label="工作台账号"]')?.value==='two')
    assert.equal(await draft.inputValue(),'仅第二个账号')
    assert.equal(await page.getByText('只属于第一个账号',{exact:true}).count(),0)

    const tasks=pause('/lingxi/tasks'), participants=pause('/accounts')
    await visit('workspace/lingxi/tasks')
    await input('发送口令').fill('正在填写的草稿')
    assert.ok(await button('全选账号').isDisabled())
    assert.equal(await page.getByText('暂无发送计划',{exact:true}).count(),0)
    participants()
    await button('全选账号').click()
    assert.equal(await input('发送口令').inputValue(),'正在填写的草稿')
    tasks()
    await page.getByText('暂无发送计划',{exact:true}).waitFor()
    await layout()

    // 共享目录已合并到工作台。用实际口令编辑器验证名单慢读期间的筛选与保存保护。
    const pool=pause('/lingxi/campaign/accounts')
    await visit('workspace/commands')
    await waitEnabled('编辑 未开始的计划')
    await edit.click()
    await input('筛选账号').fill('0002')
    const second = page.getByRole('checkbox', {name:/138\*+0002/})
    assert.ok(await second.isDisabled())
    assert.ok(await button('保存计划').isDisabled())
    pool()
    await page.getByText('原计划可选 1/1 · 全部可选 2 个号码').waitFor()
    assert.equal(await input('筛选账号').inputValue(), '0002')
    assert.ok(await second.isEnabled())
    assert.equal(await page.getByRole('checkbox', {name:/138\*+0001/}).count(),0)
    await layout()

    allowed=false
    await visit('workspace/commands')
    await page.getByText('没有口令任务权限',{exact:true}).waitFor()
    assert.ok(!calls.includes('/lingxi/campaign') && !calls.includes('/accounts'))
    assert.equal(await add.count(),0)
    assert.deepEqual(issues,[])
    await page.close()
    console.log(width,'权限、口令表格、延迟响应、账号切换、草稿及口令账号筛选通过')
  }
} finally {await browser.close()}
