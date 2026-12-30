import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const base = process.env.WORKSPACE_TEST_BASE || 'http://127.0.0.1:4187'
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
try {
  for (const width of [1440, 320]) {
    for (const verified of [true, false]) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: 'reduce', serviceWorkers: 'block' })
      page.setDefaultTimeout(5000)
      const posts = [], errors = []
      page.on('pageerror', error => errors.push(error.message))
      const account = { id: 'fixture', source: 'sms', credentialKind: 'sms', revision: 2, phoneMasked: '199****0101', state: 'login_required' }
      await page.route('**/*', async route => {
        const req = route.request(), url = new URL(req.url())
        if (url.origin !== base) return route.abort()
        if (!url.pathname.startsWith('/api/')) return route.continue()
        if (url.pathname === '/api/admin/me') return route.fulfill({status: 401, json: {ok:false}})
        if (url.pathname === '/api/access-logs/page-view') return route.fulfill({json:{ok:true, data:{}}})
        const path = url.pathname.replace(/^\/api\/workspace\/v1/, '')
        if (req.method() === 'POST') posts.push(path)
        let data
        if (path === '/status') data = {enabled:true, available:true, canManageCommands:true}
        else if (path === '/accounts') data = {accounts:[account]}
        else if (path === '/candidate-accounts') data = {accounts:[]}
        else if (path === '/auth/sms') data = {attemptId:'fixture', phoneMasked:account.phoneMasked, retryAfter:60}
        else if (path === '/auth/login') {
          account.state = verified ? 'ready' : 'app_ready'
          data = {account, verification:{ok:verified, appOk:true}}
        } else if (path === '/accounts/fixture/refresh') {
          account.state = 'ready'
          assert.deepEqual(req.postDataJSON(), {verifyMobileSession:true, revision:2})
          data = {account, verification:{ok:true, appOk:true}}
        } else {
          errors.push(path)
          return route.abort()
        }
        return route.fulfill({json:{ok:true, data}})
      })
      await page.goto(base + '/v2/workspace/accounts?publicLinkId=fixture')
      await page.getByLabel('手机号码', {exact:true}).fill('19900000101')
      await page.getByRole('button', {name:'获取验证码', exact:true}).click()
      await page.getByText('验证码已发送至 199****0101').waitFor()
      await page.getByLabel('短信验证码', {exact:true}).fill('123456')
      await page.getByRole('button', {name:'登录 App', exact:true}).press('Enter')
      const retry = page.getByRole('button', {name:'重试灵犀验证'})
      if (verified) {
        await page.getByText('199****0101 App 登录成功，灵犀已验证，可用于口令任务').waitFor()
      } else {
        await page.getByText('199****0101 App 已登录，灵犀待验证。无需重新获取验证码。').waitFor()
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        await retry.press('Enter')
        await page.getByText('199****0101 灵犀登录态已验证').waitFor()
      }
      assert.equal(await retry.count(), 0)
      assert.equal(await page.getByLabel('短信验证码', {exact:true}).inputValue(), '')
      assert.deepEqual(posts, ['/auth/sms','/auth/login', ...(verified ? [] : ['/accounts/fixture/refresh'])])
      assert.deepEqual(errors, [])
      await page.close()
      console.log(width, verified ? '登录后可用于口令' : '换票失败后仅重试验证', '通过')
    }
  }
} finally { await browser.close() }
