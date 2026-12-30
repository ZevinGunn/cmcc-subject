import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const base = process.env.WORKSPACE_TEST_BASE || 'http://127.0.0.1:4187'
assert.match(base, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/)
const browser = await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true})
const stamp = '2026-12-24T10:00:00+08:00'
const number = {id:'fake',phoneMasked:'199****1001',state:'ready'}
const settings = {name:'模拟计划',enabled:true,weekdays:[2,4],accountIds:['fake'],startTime:'09:50:00.000',endTime:'09:50:05.000',burstCount:1}
const task = {id:'a',state:'completed',lastFinishedAt:stamp,completedCount:1,burstCount:1,accountId:'fake',lastResult:'当日确认'}
const run = {id:'r1',title:'模拟口令批次',kind:'campaign',state:'unknown',successCount:1,stoppedCount:15,accountCount:16,scheduledAt:stamp}
const notice = {id:'n1',title:'示例通知',state:'submitted',updatedAt:stamp}
try {
  for (const width of [1440,390,320]) {
    const page = await browser.newPage({viewport:{width,height:844},serviceWorkers:'block'})
    page.setDefaultTimeout(9000)
    const errors = [], calls = []
    page.on('pageerror', e=>errors.push(e.message))
    let resume, fail = true
    const pending = new Promise(resolve=>{resume=resolve})
    await page.route('**/*',async route=>{
      const req=route.request(),url=new URL(req.url())
      if(url.origin!==base) return route.abort()
      const path=url.pathname
      if(!path.startsWith('/api/')) return route.continue()
      let data
      if(path==='/api/admin/me') data={admin:{username:'页面测试'}}
      else if(path==='/api/access-logs/page-view') data={}
      else if(path==='/api/workspace/v1/status') data={enabled:true,available:true,canManageCommands:true}
      else if(path==='/api/workspace/v1/accounts') {
        await pending
        data={accounts:[number]}
      } else if(path==='/api/workspace/v1/lingxi/campaign' && req.method()==='GET') {
        const view=url.searchParams.get('view'), more=url.searchParams.get('cursor')==='more'
        calls.push(view)
        if(view==='summary') data={settings,phrase:{message:'模拟口令',date:'2026-12-24'},pagedHistory:true,
          serverTime:stamp,notificationsEnabled:true,tasks:[],runs:[],notifications:[]}
        if(view==='latest') data={tasks:[task]}
        if(view==='history') data={tasks:more?[{...task,id:'b',lastResult:'更早的记录'}]:[task],nextCursor:more?null:'more'}
        if(view==='runs') data={runs:more?[{...run,id:'r2',title:'往期批次'}]:[run],nextCursor:more?null:'more'}
        if(view==='run') {
          if(fail){fail=false;return route.fulfill({status:503,json:{ok:false,message:'明细读取失败'}})}
          data={run:{...run,tasks:[{...task,lastResult:'批次完整结果'},
            {...task,id:'b',state:'stopped',excludedAtWarmup:true,completedCount:0,lastResult:'App 登录状态待确认，本轮未发送'}]}}
        }
        if(view==='notifications') data={notifications:more?[{...notice,id:'n2',title:'往期通知'}]:[notice],nextCursor:more?null:'more'}
      }
      if(!data){errors.push(req.method()+' '+path);return route.abort()}
      return route.fulfill({json:{ok:true,data}})
    })
    const button=name=>page.getByRole('button',{name,exact:true})
    const click=name=>button(name).click()
    const tab=name=>page.getByRole('tab',{name,exact:true}).click()
    await page.goto(base+'/v2/workspace/commands')
    await button('编辑 模拟计划').waitFor()
    assert.ok(await button('编辑 模拟计划').isDisabled())
    assert.deepEqual(calls,['summary'])
    resume()
    await page.waitForFunction(()=>!document.querySelector('button[aria-label="编辑 模拟计划"]').disabled)
    await tab('执行记录')
    await button('查看历史记录').waitFor()
    assert.ok(!calls.includes('history') && !calls.includes('run'))
    await click('查看历史记录')
    await click('加载更早记录')
    await page.getByText('更早的记录',{exact:true}).waitFor()
    await click('查看本次完整日志')
    await page.getByText('明细读取失败',{exact:false}).waitFor()
    await click('重试')
    await page.getByText('批次完整结果',{exact:true}).waitFor()
    await page.getByText(/收到回复 1 · 已停止 15/).first().waitFor()
    await page.getByText(/预热跳过，未发送/).waitFor()
    await click('加载更多批次')
    await page.getByText('往期批次',{exact:true}).waitFor()
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false)
    await tab('推送记录')
    await click('加载更多推送记录')
    await page.getByText('往期通知 · 已提交推送',{exact:true}).waitFor()
    await page.goto(base+'/v2/workspace/commands?tab=notifications')
    await page.getByText('示例通知 · 已提交推送',{exact:true}).waitFor()
    assert.deepEqual(errors,[])
    await page.close()
  }
  console.log('口令历史模拟验收通过。1440、390、320 宽度均已验证慢账号隔离、按需查询、详情重试、逐号和批次及推送翻页、通知深链。')
} finally {await browser.close()}
