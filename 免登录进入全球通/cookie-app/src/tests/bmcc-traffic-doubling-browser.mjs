import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import fs from 'node:fs/promises'

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')
const base = process.env.BMCC_TRAFFIC_TEST_BASE_URL || 'http://127.0.0.1:4178'
const output = '/tmp/cookie-app-traffic-doubling-qa'
await fs.mkdir(output, { recursive: true })
const config = {
  id: 'builtin:enjoyTrafficDoubling', source: 'builtin', editable: false,
  activityName: 'enjoyTrafficDoubling', displayName: '欢畅流量翻番活动',
  packageId: '55412', packageCode: 'HCLLFF26', pitemShowCode: 'KT',
}
const browser = await chromium.launch({ headless: true, executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
try {
  for (const [width, height] of [[1440, 1000], [390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height } })
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    let stage = 'logged_in'
    let outcome = 'success'
    let wrongCode = true
    let sent = false
    let orderConfig
    let parameterUpdates = 0
    const session = () => ({
      id: 'mock-session', accountId: 'account-1', maskedPhone: '138****8000', stage,
      loginCacheStatus: 'reused', loginSmsCooldownSeconds: 0, orderSmsCooldownSeconds: 0,
      config: orderConfig || { ...config, productShowCode: outcome === 'missing' ? '' : 'MOCK_PRODUCT', mtOtherParams: outcome === 'missing' ? '' : '1-88.50' },
      activity: stage === 'logged_in' ? undefined : {
        resultCode: '11', eligible: false, alreadyOrdered: true, canAttempt: outcome !== 'missing' || orderConfig?.trafficParameterSource === 'manual',
        message: '当前号码已办理', readinessMessage: outcome === 'missing' && !orderConfig ? '缺少动态参数' : undefined,
        details: outcome === 'missing' ? { resultCode: '11' } : { resultCode: '11', plan_fee: '88.50', productCode: 'MOCK_PRODUCT', productDesc: '10|200' },
        response: { data: { resultCode: '11' } },
      },
      orderSms: stage === 'order_sms_required' ? { productItemName: '欢畅流量翻番活动', message: '请短信确认', response: { code: 'need_sms_check' }, sendMessage: sent ? '运营商短信已发送' : undefined, sendResponse: sent ? { data: { result: '00000' } } : undefined } : undefined,
      lastResult: stage === 'finished' ? {
        success: outcome === 'success', uncertain: outcome === 'unknown', code: outcome === 'rejected' ? '99' : 'bizSuccess',
        message: outcome === 'success' ? '运营商办理成功' : ['rejected', 'missing'].includes(outcome) ? '运营商套餐冲突' : '请求已接收',
        completedAt: new Date().toISOString(), details: { response: { resType: 'showbljg' }, resultResponse: { resultDesc: outcome === 'rejected' ? '运营商套餐冲突' : '运营商原始回调', marker: 'RAW_CALLBACK' } },
      } : undefined,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 1800000).toISOString(),
    })
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url())
      if (url.origin !== base) return route.abort()
      if (!url.pathname.startsWith('/api/')) return route.continue()
      let data
      if (url.pathname === '/api/admin/me') data = { admin: { username: 'browser-test' } }
      else if (url.pathname === '/api/accounts') data = { accounts: [{ id: 'account-1', phone: '13800138000', displayPhone: '138****8000', label: '测试账号', hasCookie: true }] }
      else if (url.pathname === '/api/business-order/defaults') data = { productCode: 'mock', pageId: 'mock', touchCode: 'mock' }
      else if (url.pathname === '/api/access-logs/page-view') data = { recorded: true }
      else if (url.pathname.endsWith('/bmcc-activity-order/presets')) data = { presets: [config], canManage: false }
      else if (url.pathname.startsWith('/api/bmcc-activity-order/sessions')) {
        if (route.request().method() === 'DELETE') data = { deleted: true }
        else {
          if (url.pathname.endsWith('/activity')) stage = 'activity_ready'
          else if (url.pathname.endsWith('/order-config')) {
            orderConfig = route.request().postDataJSON()
            assert.equal(orderConfig.trafficParameterSource, 'manual')
            assert.equal(orderConfig.packageId, '55412')
            assert.equal(orderConfig.pitemShowCode, 'KT')
            parameterUpdates += 1
            sent = false
            stage = 'activity_ready'
          }
          else if (url.pathname.endsWith('/submit')) stage = 'order_sms_required'
          else if (url.pathname.endsWith('/order-sms')) sent = true
          else if (url.pathname.endsWith('/confirm')) {
            if (wrongCode) {
              wrongCode = false
              return route.fulfill({ status: 424, json: { ok: false, message: '验证码错误', errorCode: 'CUSTOM_ORDER_SMS_MISMATCH', response: { result: '00001', resultDesc: '验证码错误' } } })
            }
            stage = 'finished'
          }
          data = { session: session() }
        }
      } else throw new Error(`Unexpected API ${url.pathname}`)
      return route.fulfill({ json: { ok: true, data } })
    })
    await page.goto(`${base}/v2/business/order`)
    await page.getByRole('button', { name: /展开全部/ }).click()
    await page.getByRole('tab', { name: /欢畅流量翻番/ }).click()
    await page.getByRole('combobox', { name: '办理账号' }).click()
    await page.getByRole('option', { name: /138\*\*\*\*8000/ }).click()
    for (outcome of ['success', 'rejected', 'unknown', 'missing']) {
      stage = 'logged_in'
      wrongCode = outcome === 'success'
      sent = false
      orderConfig = undefined
      await page.getByRole('button', { name: '建立北京移动登录会话' }).click()
      await page.getByRole('button', { name: '我知道了' }).click()
      await page.getByRole('button', { name: '查询活动', exact: true }).click()
      await page.getByRole('button', { name: '我知道了' }).click()
      await page.getByRole('region', { name: '欢畅流量翻番合约条款' }).waitFor()
      const ensureFit = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no overflow at ${width}/${outcome}`)
      await ensureFit()
      await page.getByRole('checkbox').check()
      await page.getByLabel('输入“确认订购”').fill('确认订购')
      if (outcome === 'missing') {
        assert.equal(await page.getByRole('button', { name: '提交订购', exact: true }).isDisabled(), true)
        const tiers = ['111602056550', '111602056551', '111602056552', '111602054461', '111602054462', '111602054463', '111602054464', '111602054465']
        for (const code of tiers) {
          await page.getByLabel('业务档位', { exact: true }).selectOption(code)
          assert.equal(await page.getByLabel('资源编码 productCode', { exact: true }).inputValue(), code)
        }
        await page.getByLabel('资源编码 productCode', { exact: true }).fill('CUSTOM_RESOURCE')
        await page.getByLabel('承诺消费 plan_fee（元/月）', { exact: true }).fill('-1')
        assert.equal(await page.getByRole('button', { name: '应用订购参数', exact: true }).isDisabled(), true)
        await page.getByLabel('承诺消费 plan_fee（元/月）', { exact: true }).fill('88.50')
        assert.equal(await page.getByRole('button', { name: '提交订购', exact: true }).isDisabled(), true)
        await page.getByRole('button', { name: '应用订购参数', exact: true }).click()
        await page.getByRole('button', { name: '我知道了' }).click()
        assert.equal(await page.getByRole('checkbox').isChecked(), false)
        assert.equal(await page.getByLabel('输入“确认订购”').inputValue(), '')
        assert.match(await page.getByRole('region', { name: '欢畅流量翻番合约条款' }).innerText(), /88.50 元（手动填写）/)
        await page.getByRole('checkbox').check()
        await page.getByLabel('输入“确认订购”').fill('确认订购')
        await ensureFit()
        await page.screenshot({ path: `${output}/${width}-manual-parameters.png`, fullPage: true })
      }
      assert.equal(await page.getByRole('button', { name: '提交订购', exact: true }).isEnabled(), true)
      if (outcome === 'success') await page.screenshot({ path: `${output}/${width}-activity.png`, fullPage: true })
      await page.getByRole('button', { name: '提交订购', exact: true }).click()
      assert.match(await page.getByRole('alertdialog').innerText(), /请短信确认/)
      await page.getByRole('button', { name: '我知道了' }).click()
      await page.getByRole('button', { name: '发送订购验证码', exact: true }).click()
      assert.match(await page.getByRole('alertdialog').innerText(), /运营商短信已发送/)
      await page.getByRole('button', { name: '我知道了' }).click()
      if (outcome === 'missing') {
        await page.getByRole('button', { name: '查看验证码与参数', exact: true }).click()
        const params = page.getByRole('dialog')
        await params.getByLabel('业务档位', { exact: true }).selectOption('111602056551')
        await params.getByLabel('承诺消费 plan_fee（元/月）', { exact: true }).fill('99.00')
        const bounds = await params.boundingBox()
        assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= width && bounds.y + bounds.height <= height)
        await page.screenshot({ path: `${output}/${width}-manual-sms-dialog.png` })
        await params.getByRole('button', { name: '应用修改', exact: true }).click()
        await page.getByRole('button', { name: '我知道了' }).click()
        assert.equal(await page.getByLabel('订购验证码（6 位）').count(), 0)
        assert.equal(await page.getByRole('checkbox').isChecked(), false)
        await page.getByRole('checkbox').check()
        await page.getByLabel('输入“确认订购”').fill('确认订购')
        await page.getByRole('button', { name: '提交订购', exact: true }).click()
        await page.getByRole('button', { name: '我知道了' }).click()
        await page.getByRole('button', { name: '发送订购验证码', exact: true }).click()
        await page.getByRole('button', { name: '我知道了' }).click()
        assert.equal(orderConfig.productShowCode, '111602056551')
        assert.equal(orderConfig.mtOtherParams, '1-99.00')
      }
      await page.getByLabel('订购验证码（6 位）').fill('123456')
      await page.getByRole('button', { name: '确认订购', exact: true }).click()
      if (outcome === 'success') {
        assert.match(await page.getByRole('alertdialog').innerText(), /验证码错误/)
        await page.getByRole('button', { name: '我知道了' }).click()
        assert.equal(await page.getByLabel('订购验证码（6 位）').count(), 1)
        await page.getByRole('button', { name: '确认订购', exact: true }).click()
      }
      await page.getByRole('alertdialog').waitFor()
      const dialog = await page.getByRole('alertdialog').innerText()
      assert.match(dialog, outcome === 'success' ? /运营商办理成功/ : ['rejected', 'missing'].includes(outcome) ? /运营商套餐冲突/ : /订购结果待确认/)
      assert.equal(await page.getByRole('button', { name: '返回业务订购', exact: true }).count(), 1)
      if (outcome === 'unknown') {
        await page.screenshot({ path: `${output}/${width}-unknown.png`, fullPage: true })
        await page.getByRole('button', { name: '返回业务订购', exact: true }).click()
        await page.getByRole('button', { name: '建立北京移动登录会话' }).waitFor()
        continue
      }
      await page.getByRole('button', { name: '我知道了' }).click()
      await page.getByText('RAW_CALLBACK', { exact: false }).waitFor()
      await ensureFit()
      await page.screenshot({ path: `${output}/${width}-${outcome}.png`, fullPage: true })
      await page.getByRole('button', { name: '重新开始', exact: true }).click()
    }
    assert.deepEqual(errors, [])
    assert.equal(parameterUpdates, 2)
    await page.close()
  }
  console.log(`traffic-doubling-browser: ok; screenshots: ${output}`)
} finally { await browser.close() }
