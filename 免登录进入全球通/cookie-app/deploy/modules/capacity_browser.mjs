import fs from 'node:fs'
import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const [port, key] = JSON.parse(fs.readFileSync(0,'utf8'))
const base = 'http://127.0.0.1:' + port
const prefix = '/api/modules/cmcc-1'
const headers = {'X-Module-Key': key}
const features = (await (await fetch(base+'/api/features',{headers})).json()).features
const pages = ['/','/accounts','/platforms','/lingxi/tasks'].map(x=>prefix+x).concat(features.map(f=>f.home))
assert.equal(new Set(pages).size,16)
const browser = await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'})
const errors = new Set()
const offline = new Map([
  ['/api/usage/query',[502,'USAGE_NETWORK']], ['/api/bills/query',[502,'BILLS_NETWORK']],
  ['/api/services/query',[502,'SERVICES_NETWORK']], ['/api/member-benefits/status',[502,'MEMBER_NETWORK']],
  ['/api/native-group/status',[502,'UPSTREAM_NETWORK']], ['/api/coupons',[502,'APP_TOKEN_FAILED']],
  ['/api/net-age/status',[401]], ['/api/net-age/availability',[401]]
])
const blocked = new Set(['/api/star-day/open','/api/login/select','/api/seven-day/run','/api/checkin-wechat/run'])
try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({viewport:{width,height:850}})
    page.setDefaultTimeout(5000)
    page.on('pageerror',error=>errors.add(error.message.slice(0,100)))
    await page.route('**/*',async route=>{
      const request = route.request()
      const url = new URL(request.url())
      const path = url.pathname.slice(prefix.length)
      if (url.origin !== base || !url.pathname.startsWith(prefix+'/') ||
          (request.method() !== 'GET' && !(request.method()==='POST' && path==='/api/lingxi-welfare/settings'))) {
        if (url.origin !== base || request.method() !== 'POST' || !blocked.has(path)) errors.add(request.method()+' '+url.pathname)
        return route.abort()
      }
      const response = await fetch(base+path+url.search,{headers:{...headers,'Content-Type':'application/json'},
        method:request.method(),body:request.postData(),redirect:'manual'})
      if (offline.has(path)) {
        const [status,code] = offline.get(path)
        const data = await response.clone().json().catch(()=>null)
        const localSummary = response.ok && (
          (path==='/api/native-group/status' && !url.searchParams.has('login_id') && Array.isArray(data?.accounts)) ||
          (path==='/api/net-age/availability' && data && Object.hasOwn(data,'count') &&
            (data.count===null || Number.isInteger(data.count))))
        if (!localSummary && (response.status!==status || !data || (code && data.code!==code)))
          errors.add(response.status+' '+path+' '+data?.code)
      } else if (!response.ok) errors.add(response.status+' '+path)
      await route.fulfill({status:response.status,contentType:response.headers.get('content-type')||'text/plain',
        body:Buffer.from(await response.arrayBuffer())})
    })
    for (const path of pages) {
      await page.goto(base+path,{waitUntil:'networkidle',timeout:12000})
      const stats = await page.evaluate(()=>[!!document.body.dataset.workspace,document.documentElement.scrollWidth-innerWidth,
        document.body.innerText.includes('页面加载失败')])
      if (!stats[0] || stats[1]>0 || stats[2]) errors.add(width+' '+path+' '+stats)
    }
    await page.goto(base+prefix+'/lingxi-welfare')
    const chips = page.locator('.lw-chip')
    await chips.nth(33).waitFor({state:'attached'})
    await page.locator('#lw-select-none').click()
    assert.equal(await page.locator('.lw-chip.selected').count(),0)
    const clear = page.waitForResponse(r=>r.url().endsWith('/lingxi-welfare/settings'))
    await page.locator('#lw-save-settings').click()
    assert.equal((await clear).status(),200)
    await page.reload({waitUntil:'networkidle'})
    await chips.nth(33).waitFor({state:'attached'})
    assert.equal(await page.locator('.lw-chip.selected').count(),0)
    await page.locator('#lw-select-all').click()
    assert.equal(await page.locator('.lw-chip.selected').count(),34)
    await page.locator('#lw-auto-time').fill('09:23')
    const response = page.waitForResponse(r=>r.url().endsWith('/lingxi-welfare/settings'))
    await page.locator('#lw-save-settings').click()
    assert.equal((await response).status(),200)
    await page.reload({waitUntil:'networkidle'})
    assert.equal(await page.locator('#lw-auto-time').inputValue(),'09:23')
    const saved = await page.locator('.lw-chip.selected').count()
    console.log(width,pages.length,'pages; selected 34, reloaded',saved)
    if (saved!==34) errors.add(width+' selection lost')
    await page.close()
  }
} finally { await browser.close() }
console.log([...errors])
if (errors.size) process.exitCode=1
