// 只加载本地模板的反馈节点和对应 feedback 函数，页面的所有请求均由测试拦截。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'

const source = path => readFile(new URL('../../' + path, import.meta.url), 'utf8')
const vendor = path => source('integrations/lingxi-activities/vendor/' + path)
const entries = [
  ['monthly', 'templates/monthly_coupon.html', 'static/monthly_coupon.js'],
  ['gold', 'activities/daily_gold/templates/daily_gold.html', 'activities/daily_gold/static/daily-gold.js'],
  ['seven', 'activities/seven_day/templates/seven_day.html', 'activities/seven_day/static/seven-day.js'],
  ['web-checkin', 'activities/checkin_common/templates/web_checkin.html', 'activities/checkin_common/static/web-checkin.js'],
  ['star', 'templates/star_day.html', 'static/star-day.js'],
  ['coupons', 'templates/coupons.html', 'static/coupons.js'],
]
const parts = await Promise.all(entries.map(async ([name, html, js]) => {
  const box = (await vendor(html)).match(new RegExp(`<p id="${name}-feedback"[^>]*></p>`))?.[0]
  const send = (await vendor(js)).match(/function feedback\([^)]*\)\s*\{[^{}]*\}/)?.[0]
  assert.ok(box && send, name + ' 的反馈模板或接口已变更')
  return `${box}<script>window.send['${name}'] = ${send};</script>`
}))
const script = await vendor('static/panel_message.js')
const pageHtml = `<!doctype html><script src="/panel.js"></script>
  <script>window.send={};const $=id=>document.getElementById(id);</script>
  ${parts.join('')}
  <p id="platforms-feedback" role="status">常驻平台告警</p>
  <p id="checkin-team-feedback" role="status">组队进度</p>
  <p id="ng-feedback" role="status">等待官方确认</p>
  <script>send.monthly('首屏操作完成', true)</script>`
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
try {
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const parent = `<!doctype html><script>window.notices=[];addEventListener('message',e=>notices.push(e.data))</script>
    <iframe name="panel" src="/activity" data-panel-messages="true"></iframe>
    <iframe name="standalone" src="/activity"></iframe>
    <iframe name="protected" src="/protected" data-panel-messages="true"></iframe>`
  const protectedHtml = `<!doctype html><script src="/panel.js"></script>
    <form><p id="monthly-feedback" role="status">表单校验</p></form>
    <dialog open><p id="star-feedback" role="status">对话框确认</p></dialog>
    <div role="log"><p id="gold-feedback" role="status">历史记录</p></div>
    <p id="seven-feedback" role="status"><button>保留操作</button></p>`
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/panel.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: script })
    const body = { '/': parent, '/activity': pageHtml, '/protected': protectedHtml }[path]
    return body ? route.fulfill({ contentType: 'text/html; charset=utf-8', body }) : route.abort()
  })
  await page.goto('http://127.0.0.1:45691/')
  const panel = page.frame({ name: 'panel' })
  await page.waitForFunction(() => notices.length === 1)
  await panel.evaluate(() => {
    send.gold('已加入队列', true)
    send.seven('读取失败')
    send['web-checkin']('设置成功', true)
    send.star('操作失败', true)
    send.coupons('19900001234 付款窗口结束')
  })
  await page.waitForFunction(() => notices.length === 6)
  await panel.evaluate(() => {
    send.seven('读取失败')
    send.monthly('')
    send.star('任务已停止')
  })
  await page.waitForFunction(() => notices.length >= 7)
  assert.deepEqual(await page.evaluate(() => notices.map(n => [n.level,n.text])), [
    ['success','首屏操作完成'], ['success','已加入队列'], ['error','读取失败'],
    ['success','设置成功'], ['error','操作失败'], ['info','199****1234 付款窗口结束'], ['info','任务已停止'],
  ])
  for (const [name] of entries) assert.equal(await panel.locator('#'+name+'-feedback').isVisible(), false)
  assert.equal(await panel.locator('p:visible').count(), 3)
  assert.equal(await page.frame({ name: 'protected' }).locator('p:visible').count(), 4)
  assert.equal(await page.frame({ name: 'standalone' }).locator('#monthly-feedback').isVisible(), true)
  assert.deepEqual(errors, [])
  console.log('六种活动反馈、首屏与重复错误、号码脱敏、独立版及表单/日志隔离通过')
} finally { await browser.close() }
