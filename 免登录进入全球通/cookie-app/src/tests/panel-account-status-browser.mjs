// 合成同尾号、跨日与长列表。所有接口由本文件提供，所有写操作限于内存模拟。
import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const base = process.env.WORKSPACE_TEST_BASE || 'http://127.0.0.1:4187'
assert.match(base, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/)
const stamp = new Date().toISOString()
const yesterday = new Date(Date.now() - 86400000).toISOString()
const accounts = Array.from({length:160}, (_,i) => ({
  id: 'account-' + i, label: '样本 ' + i, phoneMasked: '199****' + String(i || 1).padStart(4,'0'),
  cookieUpdatedAt: stamp, updatedAt: stamp, hasCookie: true, qqtSignUpdatedAt: i === 3 ? yesterday : stamp,
  qqtSignState: ['signed', 'unsigned', 'unknown', 'signed'][i],
  qqtSignStatus: i === 4 ? '未成功' : undefined,
}))
const browser = await chromium.launch({executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true})
const errors = []
try {
  for (const width of [1440,1024,390,320]) {
    const page = await browser.newPage({viewport:{width,height:844}, reducedMotion:'reduce',serviceWorkers:'block'})
    page.setDefaultTimeout(7500)
    page.on('pageerror', error => errors.push(error.message))
    let releaseAccounts, accountMode = 'full'
    const initialAccounts = new Promise(resolve => { releaseAccounts = resolve })
    const modulePath = '/api/modules/cmcc-1/api/accounts'
    const moduleAccounts = ['native-b','native-a'].map(id => ({
      id, phone_masked: '199****0101', name: id === 'native-a' ? '甲' : '乙', status: 'active',
      keepalive: { last_ok_at: Date.now() / 1000 }, has_auto_login: true,
    }))
    const numbers = ['a','b','c'].map(id => ({
      id: 'pool-' + id, phoneMasked: id === 'c' ? '199****0102' : '199****0101',
      health:'valid', lingxi: id === 'c' ? 'unconfirmed' : 'valid',
      checkinToday: id === 'c' ? undefined : id === 'a' ? 'signed' : 'unsigned',
      welfareToday: id === 'c' ? undefined : 'completed',
      sources: [{id:'sms-' + id,kind:'sms',revision:4,health:'valid'},
        ...(id === 'c' ? [] : [{id:'source-' + id,kind:'module',moduleAccountId:'native-' + id}])],
    }))
    const writes = [], authCalls = []
    const resourceRoot = '/api/workspace-captcha/' + 'a'.repeat(64) + '/'
    let partial = false
    await page.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url()), path = url.pathname
      if(url.origin !== base) return route.abort()
      if(!path.startsWith('/api/')) return route.continue()
      if(path === resourceRoot + 'frame') {
        return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><body>合成官方验证挑战</body>'})
      }
      if(request.method() === 'POST' && path.startsWith('/api/workspace/v1/auth/')) {
        const action = path.split('/').at(-1)
        authCalls.push(action)
        if(action === 'sms') return route.fulfill({json:{ok:true,data:{attemptId:'fixture',retryAfter:60,phoneMasked:'199****0102'}}})
        if(action === 'login') return route.fulfill({status:422,json:{ok:false,errorCode:'214100',message:'需手动验证'}})
        if(action === 'challenge') return route.fulfill({json:{ok:true,data:{resourceRoot}}})
      }
      if(path === '/api/workspace/v1/number-pool') {
        const data = partial ? { numbers: [numbers[2]], unavailable: ['账号中心', '周三充值日'] } : { numbers }
        return route.fulfill({json:{ok:true,data}})
      }
      if(path === '/api/workspace/activities-app/integration/number-activities') return route.fulfill({json:{actions:[]}})
      if(path === modulePath) {
        if (partial) return route.fulfill({status:503,json:{}})
        return route.fulfill({json:{accounts:moduleAccounts}})
      }
      if(path === modulePath + '/native-a/events') return route.fulfill({json:{events:[
        {created_at: Date.now()/1000, event_type:'保活', message:'模拟核验完成'},
      ]}})
      if(request.method() === 'PATCH' && path === modulePath + '/native-a') {
        const account = moduleAccounts.find(a => a.id === 'native-a')
        account.name = request.postDataJSON().name
        writes.push(account.name)
        return route.fulfill({json:{account,message:'备注已更新'}})
      }
      if(request.method() === 'POST' && path === modulePath + '/reorder') {
        const order = request.postDataJSON().account_ids
        writes.push(order)
        moduleAccounts.sort((a,b) => order.indexOf(a.id) - order.indexOf(b.id))
        return route.fulfill({json:{accounts:moduleAccounts,primary_changed:true,message:'主号已更新'}})
      }
      if(request.method() === 'POST' && path === modulePath + '/native-a/refresh') {
        writes.push('keepalive')
        return route.fulfill({json:{account:moduleAccounts.find(a => a.id === 'native-a'),message:'保活已完成'}})
      }
      if(request.method() === 'POST' && path === '/api/workspace/v1/accounts/sms-c/refresh') {
        writes.push(request.postDataJSON())
        numbers[2].lingxi = 'valid'
        return route.fulfill({json:{ok:true,data:{
          account:{id:'sms-c',phoneMasked:'199****0102',state:'ready'},verification:{ok:true,appOk:true},
        }}})
      }
      if(request.method() !== 'GET' && path !== '/api/access-logs/page-view') {
        errors.push('意外写入 ' + path)
        return route.abort()
      }
      if(path === '/api/tasks/list' && url.searchParams.get('accountId')==='account-0'){
        return route.fulfill({json:{ok:true,data:{tasks:[{id:'test-success',status:'success',type:'query_info',
          totalCount:1,completedCount:1,successCount:1,failedCount:0,scopeType:'selected_accounts',
          createdAt:stamp,updatedAt:stamp,items:[]}], history:{counts:{all:1}}}}})
      }
      if(path === '/api/modules/cmcc-1/api/activity-availability') {
        return route.fulfill({json:{available:160,total:160,activities:{checkin:{confirmed:160}}}})
      }
      if(path === '/api/accounts') {
        await initialAccounts
        if(accountMode === 'error') return route.fulfill({status:503,json:{ok:false,message:'账号读取失败（合成）'}})
        if(accountMode === 'empty') return route.fulfill({json:{ok:true,data:{accounts:[]}}})
      }
      const data = {
        '/api/admin/me':{admin:{username:'测试管理员'}},
        '/api/access-logs/page-view':{},'/api/accounts':{accounts},
      }[path]
      if(!data) {errors.push('未模拟 ' + path);return route.abort()}
      return route.fulfill({json:{ok:true,data}})
    })
    const noOverflow = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),false)
    await page.goto(base+'/v2/accounts')
    const lookup = page.getByPlaceholder('搜索账号、备注、用户或专属链接')
    await lookup.waitFor()
    await page.locator('section[aria-busy="true"]').filter({has:lookup}).waitFor()
    assert.equal(await page.locator('[role=status].sr-only').filter({hasText:'正在读取账号'}).count() > 0, true)
    assert.equal(await page.locator('.panel-skeleton, .ant-skeleton, .animate-pulse').count(), 0)
    assert.equal(await page.getByText(/暂无账号|没有匹配的账号|共 0 个/).count(), 0)
    if(width >= 768) await page.getByRole('columnheader',{name:'健康状态'}).waitFor()
    else assert.equal(await page.getByRole('checkbox', {name:/选择本页/}).isDisabled(),true)
    await lookup.fill('样本 159')
    releaseAccounts()
    await page.getByText('样本 159',{exact:true}).waitFor()
    assert.equal(await lookup.inputValue(), '样本 159')
    await lookup.fill('查不到的样本')
    await page.getByText('没有匹配的账号',{exact:true}).waitFor()
    await page.getByRole('button',{name:'清除筛选'}).click()
    await page.getByText('全球通今日已签到',{exact:true}).waitFor()
    assert.equal(await page.getByText('全球通今日已签到',{exact:true}).count(),1)
    assert.equal(await page.getByText('全球通今日未签到',{exact:true}).count(),1)
    assert.equal(await page.getByText(/^全球通签到待核对/).count(),1)
    assert.equal(await page.getByText(/^样本 \d+$/).count(),20)
    await noOverflow()
    const open = width < 768 ? page.getByText('样本 0',{exact:true}) : page.getByRole('button',{name:'打开 样本 0',exact:true})
    await open.click()
    const drawer=page.getByRole('dialog',{name:'账号详情'})
    await drawer.getByText('近期参与批次').waitFor()
    await drawer.getByText(/查询账号信息|查询信息/).waitFor()
    assert.equal(await drawer.getByRole('link',{name:'查看全部记录'}).getAttribute('href'),'/v2/tasks?accountId=account-0')
    await drawer.getByLabel('关闭账号详情').click()
    await drawer.waitFor({state:'hidden'})
    if(width < 768){
      const bar = page.getByLabel('已选业务账号操作')
      assert.equal(await bar.count(),0)
      await page.getByLabel('选择 样本 0',{exact:true}).check()
      await bar.waitFor()
      const box = await bar.boundingBox()
      assert.ok(box && box.y+box.height<=845 && box.x>=0 && box.x+box.width<=width)
      await bar.getByText('更多').click()
      await page.getByText('批量删除').click()
      await page.getByText('永久删除选中的账号？').waitFor()
      await page.getByRole('button',{name:/取\s*消/}).last().click()
      await page.locator('.ant-pagination-next').click()
      await page.getByLabel('选择 样本 20',{exact:true}).check()
      assert.match(await bar.innerText(),/已选 2/)
      await page.getByPlaceholder('搜索账号、备注、用户或专属链接').fill('样本 159')
      await page.getByText('样本 159',{exact:true}).waitFor()
      await bar.getByText('包含 2 个筛选外账号').waitFor()
      await bar.getByLabel('清空选择').click()
      await bar.waitFor({state:'hidden'})
      await noOverflow()
    }
    accountMode = 'error'
    await page.reload()
    await page.getByText('账号数据暂不可用',{exact:true}).waitFor()
    assert.equal(await page.getByText('暂无账号',{exact:true}).count(),0)
    accountMode = 'empty'
    await page.getByRole('button',{name:'重试',exact:true}).click()
    await page.getByText('暂无账号',{exact:true}).waitFor()
    await page.getByText('共 0 个，0 个待处理',{exact:true}).waitFor()
    if(width >= 768) await page.getByRole('columnheader',{name:'健康状态'}).waitFor()
    else assert.ok(await page.getByRole('checkbox',{name:/选择本页/}).isDisabled())
    await noOverflow()
    if(width === 1024 || width === 320) await page.emulateMedia({colorScheme:'dark'})
    await page.goto(base+'/v2/modules/accounts')
    const pool = page.getByRole('region',{name:'号码状态与活动'})
    const rows = pool.getByRole('article')
    const rowA = rows.filter({hasText:'甲'})
    await rowA.waitFor()
    assert.equal(await rows.count(), 3)
    assert.equal(await pool.getByText('199****0101',{exact:true}).count(),2)
    assert.equal(await pool.getByRole('link',{name:'福利官 已完成'}).count(),2)
    await rows.first().getByText('乙',{exact:true}).waitFor()
    await rows.first().getByText('主号',{exact:true}).waitFor()
    await noOverflow()
    await pool.getByRole('button',{name:'短信登录'}).click()
    await page.getByLabel('手机号码',{exact:true}).waitFor()
    assert.deepEqual(authCalls,[])
    await page.getByLabel('手机号码',{exact:true}).fill('19900000102')
    await page.getByRole('button',{name:'获取验证码'}).click()
    await page.getByText('验证码已发送至 199****0102').waitFor()
    await page.getByLabel('短信验证码',{exact:true}).fill('123456')
    const login = page.getByRole('button',{name:'登录 App'})
    await login.click()
    await page.frameLocator('iframe[title="中国移动官方滑块验证"]').getByText('合成官方验证挑战').waitFor()
    assert.equal(await login.isDisabled(),true)
    assert.deepEqual(authCalls,['sms','login','challenge'])
    await noOverflow()
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({state:'hidden'})
    await rowA.getByRole('button',{name:/来源与记录/}).click()
    await rowA.getByRole('button',{name:'账号日志'}).click()
    await page.getByText(/模拟核验完成/).waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({state:'hidden'})
    await rowA.getByRole('button',{name:'备注'}).click()
    const draft = page.getByLabel('账号备注',{exact:true})
    await draft.fill('甲的备注草稿')
    numbers[0].welfareToday = 'failed'
    await page.evaluate(() => {
      const channel = new BroadcastChannel('shared-app-accounts')
      channel.postMessage({ type: 'accounts-changed' })
      channel.close()
    })
    await rowA.getByRole('link',{name:'福利官 失败'}).waitFor()
    assert.equal(await draft.inputValue(), '甲的备注草稿')
    assert.deepEqual(writes,[])
    await page.getByRole('button',{name:'保存备注'}).click()
    await rowA.getByText('甲的备注草稿',{exact:true}).waitFor()
    await rowA.getByRole('button',{name:'刷新保活'}).click()
    await rowA.getByText('保活已完成',{exact:true}).waitFor()
    await rowA.getByRole('button',{name:'置为主号'}).click()
    await rows.first().getByText('甲的备注草稿',{exact:true}).waitFor()
    await rowA.getByText('主号',{exact:true}).waitFor()
    const independent = rows.filter({hasText:'199****0102'})
    await independent.getByRole('button',{name:/来源与记录/}).click()
    await independent.getByRole('button',{name:'验证 / 换票'}).click()
    await independent.getByRole('link',{name:'灵犀口令 有效'}).waitFor()
    assert.deepEqual(writes,['甲的备注草稿','keepalive',['native-a','native-b'],{verifyMobileSession:true,revision:4}])
    await noOverflow()
    await page.goto(base + '/v2/activities/accounts?account=sms-c')
    await page.waitForURL(base + '/v2/modules/accounts?account=sms-c')
    await independent.getByText('登录来源与核对时间').waitFor()
    assert.equal(await rows.count(),1)
    await pool.getByRole('button',{name:'查看全部号码'}).click()
    await rowA.waitFor()
    partial = true
    await pool.getByRole('button',{name:'刷新列表'}).click()
    await pool.getByText(/账号保活信息暂不可用/).waitFor()
    await pool.getByText(/账号中心、周三充值日暂不可用/).waitFor()
    await independent.getByRole('link',{name:'签到有礼 待确认'}).waitFor()
    assert.equal(await rows.count(),1)
    await noOverflow()
    console.log(width, '业务账号分页、同掩码归并、排序、备注草稿、日志、保活、独立补验和部分服务降级通过')
    await page.close()
  }
  assert.deepEqual(errors,[])
} finally { await browser.close() }
