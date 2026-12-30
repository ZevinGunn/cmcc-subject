import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import {spawn} from 'node:child_process'
import readline from 'node:readline'
import {chromium} from 'playwright'

const fixture=spawn('.workspace/activities-venv/bin/python',['-B','deploy/modules/welfare_visibility_fixture.py'],{stdio:['ignore','pipe','pipe']})
const lines=readline.createInterface({input:fixture.stdout})
const config=await new Promise((resolve,reject)=>{
  lines.once('line',line=>{try{resolve(JSON.parse(line))}catch(error){reject(error)}})
  fixture.once('exit',code=>reject(Error('fixture exited '+code)))
  fixture.stderr.on('data',chunk=>process.stderr.write(chunk))
})
const origin='http://127.0.0.1:'+config.port, prefix='/api/modules/cmcc-1'
await fs.mkdir('/tmp/welfare-visibility',{recursive:true})
const browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true})
const errors=[],unexpectedWrites=[]
try{
 for(const width of [1440,390,320]){
  const context=await browser.newContext({viewport:{width,height:900},extraHTTPHeaders:{'X-Module-Key':config.key},reducedMotion:'reduce'})
  const page=await context.newPage()
  page.on('pageerror',e=>errors.push(e.message))
  await page.route('**/*',route=>{
   const req=route.request(),url=new URL(req.url())
   if(url.origin!==origin)return route.abort()
   if(req.method()!=='GET'&&!url.pathname.endsWith('/api/lingxi-welfare/settings')){unexpectedWrites.push(url.pathname);return route.abort()}
   return route.continue()
  })
  await page.goto(origin+'/fixture')
  const frame=page.frameLocator('#welfare')
  await frame.locator('#lw-account-directory-count').getByText('共 16 个 · 可参与 13 个 · 需处理 3 个',{exact:true}).waitFor()
  assert.equal(await frame.locator('.lw-chip').count(),16)
  assert.equal(await frame.locator('.lw-chip.is-unavailable').count(),3)
  const chip=frame.locator('.lw-chip').filter({hasText:'199****0000'})
  await chip.getByText('续期待确认',{exact:true}).waitFor()
  await chip.getByText(/214201/).waitFor()
  await frame.locator('#lw-select-all').click()
  assert.equal(await frame.locator('.lw-chip[aria-pressed=true]').count(),13)
  assert.equal(await chip.isDisabled(),true)
  await page.screenshot({path:`/tmp/welfare-visibility/${width}-accounts.png`,fullPage:true})
  await frame.getByRole('tab',{name:'打卡记录',exact:true}).click()
  const history=frame.locator('.lw-acc-row').filter({hasText:'199****0000'})
  await history.getByText('fixture-history-0',{exact:true}).waitFor()
  assert.equal(await history.getByRole('button',{name:'重新打卡',exact:true}).isDisabled(),true)
  await page.screenshot({path:`/tmp/welfare-visibility/${width}-history.png`,fullPage:true})
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  assert.ok(await frame.locator('html').evaluate(el=>el.scrollWidth<=el.clientWidth))
  await frame.getByRole('tab',{name:'参与与计划',exact:true}).click()
  const response=await context.request.get(origin+prefix+'/api/lingxi-welfare/status')
  const data=await response.json()
  const target=data.accounts.find(a=>a.phone_masked==='199****0000')
  target.status='active';target.eligible=true;target.availability_label='可参与';target.availability_message='合成恢复'
  await page.route('**/api/lingxi-welfare/status',route=>route.fulfill({json:data}))
  await frame.locator('#lw-refresh-btn').click()
  await frame.locator('#lw-account-directory-count').getByText('共 16 个 · 可参与 14 个 · 需处理 2 个',{exact:true}).waitFor()
  assert.equal(await chip.isDisabled(),false)
  assert.equal(await frame.locator('.lw-chip').count(),16)
  target.status='degraded';target.eligible=false;target.availability_label='续期待确认';target.availability_message='合成续期待确认（214201）'
  await frame.locator('#lw-refresh-btn').click()
  await frame.locator('#lw-account-directory-count').getByText('共 16 个 · 可参与 13 个 · 需处理 3 个',{exact:true}).waitFor()
  assert.equal(await frame.locator('.lw-chip').count(),16)
  await context.close()
 }
 assert.deepEqual(errors,[])
 assert.deepEqual(unexpectedWrites,[])
 console.log('16 个号码保留、3 个异常原因、历史可见、恢复和退化状态切换、不可用账号操作及三种屏宽通过')
}finally{
 await browser.close()
 lines.close()
 fixture.kill('SIGTERM')
}
