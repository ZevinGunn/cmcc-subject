import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const base = process.env.WORKSPACE_TEST_BASE || 'http://127.0.0.1:4194'
assert.match(base, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/)
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const now = () => new Date().toISOString()
const old = () => new Date(Date.now() - 6 * 60_000).toISOString()
const address = '203.0.113.100'
const localAddress = '192.168.100.180'
const settings = { name:'口令测试', enabled:true, accountIds:[], weekdays:[2,4], startTime:'10:00:00.000', endTime:'10:00:05.000', burstCount:5 }
const admin = { id:'fixture', username:'admin', role:'super_admin' }
try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport:{width,height:864}, serviceWorkers:'block', colorScheme:width===390?'dark':'light' })
    page.setDefaultTimeout(6000)
    const errors = []
    let reads = 0, actor = admin, status = 200
    const snapshot = { device:'en0', localAddress, publicAddress:address, checkedAt:now(), connections:[] }
    const actual = { service:'workspace', device:'en0', localAddress, localPort:59671, remoteAddress:'198.51.100.20', connectedAt:now() }
    page.on('pageerror',error=>errors.push(error.message))
    await page.route('**/*',async route=>{
      const req=route.request(), url=new URL(req.url()), path=url.pathname
      if (url.origin!==base) return route.abort()
      if (!path.startsWith('/api/')) return route.continue()
      if (path==='/api/access-logs/page-view') return route.fulfill({json:{ok:true,data:{}}})
      if (req.method()!=='GET') { errors.push(req.method()+' '+path); return route.abort() }
      const success = data => route.fulfill({json:{ok:true,data}})
      if (path==='/api/workspace/v1/number-pool') return success({numbers:[]})
      if (path==='/api/admin/me') return actor ? success({admin:actor}) : route.fulfill({status:401,json:{ok:false}})
      if (path==='/api/admin/activity-egress') {
        assert.equal(url.search,'')
        reads++
        return status===200 ? success(snapshot) : route.fulfill({status,json:{ok:false,message:'不可用'}})
      }
      if (path==='/api/workspace/v1/status') return success({enabled:true,available:true,canManageCommands:true})
      if (path==='/api/workspace/v1/accounts') return success({accounts:[]})
      if (path==='/api/workspace/v1/lingxi/campaign') {
        return success({settings, phrase:{message:'示例',date:now().slice(0,10)},serverTime:now(),pagedHistory:true,tasks:[],runs:[],notifications:[]})
      }
      if (path==='/api/modules/cmcc-1/api/checkin/summary') return route.fulfill({json:{day:now().slice(0,10),server_time:now(),accounts:[]}})
      if (path==='/api/modules/cmcc-1/api/activity-account-counts') return route.fulfill({json:{available:0,total:0}})
      if (path.startsWith('/api/modules/') || path.startsWith('/api/workspace/activities-app/')) {
        return route.fulfill({contentType:'text/html',body:'<html><body><main>合成活动页</main></body></html>'})
      }
      errors.push(path)
      return route.abort()
    })
    const visit = path => page.goto(base+'/v2/'+path)
    const region = page.getByRole('region',{name:'活动服务出口'})
    const summary = region.locator('.egress-summary')
    const refresh = () => region.getByRole('button',{name:'刷新服务出口'}).click()
    const check = async label => {
      await summary.getByText(label,{exact:true}).waitFor()
      // 等页面容器的滑入动效结束后再量子元素，避免把过渡中的位移记成布局溢出。
      await page.locator('.panel-page').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished.catch(() => {}))))
      assert.ok(await region.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().right<=window.innerWidth),
        JSON.stringify([page.url(),await region.evaluate(el=>[el.scrollWidth, el.clientWidth,el.getBoundingClientRect().right,window.innerWidth])]))
    }
    await visit('workspace/commands')
    await check('暂无连接记录')
    assert.ok((await summary.textContent()).includes(address))
    const open = region.getByRole('button',{name:'展开服务出口详情'})
    await open.focus()
    await page.keyboard.press('Enter')
    await region.getByText(/公网 IP 来自本机网卡/).waitFor()
    assert.equal(await region.getByRole('listitem').count(),4)
    snapshot.connections = [actual]
    await refresh()
    await check('近期来源匹配')
    await region.getByText('en0 · '+localAddress+':59671 → '+actual.remoteAddress,{exact:true}).waitFor()
    assert.ok(await region.evaluate(el=>[...el.querySelectorAll('li, .egress-fields')].every(row=>row.scrollWidth<=row.clientWidth)))
    if (process.env.EGRESS_SCREENSHOTS) await region.screenshot({path:process.env.EGRESS_SCREENSHOTS+'/'+width+'.png'})
    actual.device='utun9'
    await refresh()
    await check('连接来源不匹配')
    actual.device='en0'
    actual.localAddress='192.168.100.199'
    await refresh()
    await summary.getByText(actual.localAddress,{exact:true}).waitFor()
    await check('连接来源不匹配')
    actual.localAddress=localAddress
    snapshot.device=null
    await refresh()
    await check('未确认物理网卡')
    snapshot.device='en0'
    actual.connectedAt=old()
    await refresh()
    await check('连接记录已过期')
    actual.connectedAt=now()
    snapshot.publicAddress=null
    await refresh()
    await check('公网出口待确认')
    snapshot.publicAddress=address
    snapshot.checkedAt=old()
    await refresh()
    await check('探测已过期')
    assert.ok(!(await summary.textContent()).includes(address))
    snapshot.checkedAt=now()
    await refresh()
    await check('近期来源匹配')
    status=403
    await refresh()
    await check('读取失败')
    for (const ip of [localAddress,address,actual.remoteAddress]) assert.ok(!(await region.textContent()).includes(ip))
    status=200
    snapshot.checkedAt=now()
    for (const [path, service] of [['modules/lingxi-welfare','活动模块'], ['activities/checkin','活动模块'], ['activities/checkin?view=activity','活动模块'], ['activities/recharge','活动工作台']]) {
      await visit(path)
      if (path.includes('?view=')) await page.waitForURL(base+'/v2/'+path.split('?')[0])
      await check('暂无连接记录')
      await summary.getByText(service,{exact:true}).waitFor({state:'attached'})
    }
    const count = reads
    for (const [who,query] of [[{...admin,id:'portal:admin'},''], [{...admin,role:'admin'},''], [admin,'?link=test'], [null,'?publicLinkId=test']]) {
      actor=who
      await visit('workspace/commands'+query)
      await page.getByRole('button',{name:'新增计划',exact:true}).waitFor()
      assert.equal(await region.count(),0)
      assert.equal(reads,count)
    }
    assert.deepEqual(errors,[])
    await page.close()
    console.log(width,'出口探测、实际连接、路由切换、过期状态、管理员隔离通过')
  }
} finally { await browser.close() }
