import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { chromium } from 'playwright'

const base = process.env.WORKSPACE_TEST_BASE || 'http://127.0.0.1:4189'
assert.match(base, /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/)
const folder = '/tmp/cmcc-opening'
await mkdir(folder, { recursive: true })
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })

// 除本地生产包及品牌资源外，页面只接收合成响应。
const mock = {
  '/api/admin/me': { admin: { username: '界面测试' } },
  '/api/access-logs/page-view': {},
  '/api/accounts': { accounts: [] },
  '/api/tasks/list': { tasks: [], summary: { runningCount: 0, todayFinishedTasks: 0, todaySuccessfulItems: 0 } },
  '/api/tasks/schedules/list': { schedules: [] },
  '/api/workspace/v1/number-pool': { numbers: [] },
  '/api/workspace/v1/lingxi/campaign': { plans: [], runs: [], notifications: [] },
  '/api/workspace/v1/lingxi/conversations': { conversations: [] },
  '/api/workspace/v1/lingxi/tasks': { tasks: [] },
  '/api/workspace/v1/accounts': { accounts: [{ id: 'fixture', phoneMasked: '199****0001', state: 'ready' }] },
  '/api/workspace/v1/status': { enabled: true, available: true, canManageCommands: true },
}
const modules = {
  '/api/modules/cmcc-1/api/panel-agenda': { plans: [], missing: [] },
  '/api/modules/cmcc-1/api/activity-account-counts': { total: 0, available: 0 },
  '/api/workspace/activities-app/recharge/api/plans': { plans: [], configured: true },
}
function gate() {
  let release
  const pending = new Promise(resolve => { release = resolve })
  return { release, pending }
}

async function verify(width, preference, system, reduce) {
  const page = await browser.newPage({
    viewport: { width, height: 850 }, colorScheme: system, serviceWorkers: 'block',
    reducedMotion: reduce ? 'reduce' : 'no-preference',
  })
  page.setDefaultTimeout(9000)
  const errors = []
  const entry = gate(), shell = gate(), desk = gate(), plans = gate()
  const firstFailure = gate(), firstCheck = gate(), crossCheck = gate(), retry = gate()
  const simulateFirstFailure = preference === 'system'
  const admin = [...(simulateFirstFailure ? [firstFailure] : []), firstCheck, crossCheck, retry]
  let attempts = 0
  let authorized = false
  await page.addInitScript(mode => {
    localStorage.setItem('panel-color', mode)
    window.oldFallback = false
    new MutationObserver(() => {
      if (document.body?.textContent.includes('正在打开页面…')) window.oldFallback = true
    }).observe(document, { childList: true, subtree: true })
  }, preference)
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', async route => {
    const request = route.request()
    const { origin, pathname } = new URL(request.url())
    if (origin === base && (request.method() === 'GET' ||
        (request.method() === 'POST' && pathname === '/api/access-logs/page-view'))) {
      if (pathname === '/v2' || pathname.startsWith('/brand/') || pathname.startsWith('/assets/')) {
        if (/\/index-[^/]+\.js$/.test(pathname)) await entry.pending
        if (/\/V2App-[^/]+\.js$/.test(pathname)) await shell.pending
        if (/\/V2Dashboard-[^/]+\.js$/.test(pathname)) await desk.pending
        if (/\/V2AutomationsPage-[^/]+\.js$/.test(pathname)) await plans.pending
        return route.continue()
      }
      if (pathname === '/api/admin/me') {
        const current = attempts++
        if (current >= admin.length) {
          errors.push('重复权限校验')
          return route.abort()
        }
        await admin[current].pending
        if (admin[current] === firstFailure || admin[current] === crossCheck) {
          return route.fulfill({ status: 503, json: { ok: false } })
        }
        authorized = true
      } else if (!authorized && pathname !== '/api/access-logs/page-view') {
        errors.push('权限校验未完成就读取 ' + pathname)
      }
      if (Object.hasOwn(mock, pathname)) return route.fulfill({ json: { ok: true, data: mock[pathname] } })
      if (Object.hasOwn(modules, pathname)) return route.fulfill({ json: modules[pathname] })
    }
    errors.push(request.method() + ' ' + pathname)
    return route.abort()
  })

  const panel = page.locator('.panel-app')
  const opening = page.locator('.opening-view:visible')
  const color = preference === 'system' ? system : preference
  const screenshot = name => page.screenshot({ path: folder + '/' + width + '-' + name + '.png' })
  async function checkView(stage, scope, expected = color) {
    const element = scope === 'panel' ? panel.locator('.opening-view:visible') :
      scope === 'html' ? page.locator('#root > .opening-view:visible') : opening
    await element.waitFor()
    assert.equal(await opening.count(), 1, stage + ' 只能显示一层加载画面')
    assert.equal(await element.getAttribute('role'), 'status')
    const label = await element.getAttribute('aria-label')
    assert.ok(label?.trim(), '应有可读状态描述')
    if (['react', 'react-retry', 'access', 'checking-again'].includes(stage)) assert.match(label, /权限/)
    if (scope !== 'panel') assert.match(await element.innerText(), /移动能力面板/)
    const metrics = await element.evaluate(node => {
      const box = node.getBoundingClientRect()
      let background = ''
      for (let target = node; target; target = target.parentElement) {
        const value = getComputedStyle(target).backgroundColor
        if (value !== 'rgba(0, 0, 0, 0)') { background = value; break }
      }
      const rgb = background.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? [255, 255, 255]
      const motions = node.getAnimations({ subtree: true }).filter(a =>
        a.playState === 'running' && a.effect.getComputedTiming().duration > 1)
      return {
        width: box.width, height: box.height, top: box.top,
        header: document.querySelector('.panel-topbar')?.getBoundingClientRect().bottom,
        overflow: document.documentElement.scrollWidth > innerWidth + 1,
        dark: rgb.reduce((a, b) => a + b, 0) < 3 * 128, background, motions: motions.length,
      }
    })
    assert.equal(metrics.overflow, false, stage + ' 横向溢出')
    assert.equal(metrics.dark, expected === 'dark', stage + ' 主题不符 ' + metrics.background)
    if (scope === 'panel') {
      assert.ok(metrics.top >= metrics.header - 1, stage + ' 不应覆盖顶部导航')
      assert.equal(await panel.getAttribute('data-color'), expected)
    } else {
      assert.ok(metrics.width >= width - 1 && metrics.height >= 849, stage + ' 应铺满视口')
    }
    if (reduce) assert.equal(metrics.motions, 0, stage + ' 减少动态效果时仍有动画')
    else assert.ok(metrics.motions > 0, stage + ' 未检测到加载动效')
    await screenshot(stage)
  }
  const accessAlert = page.getByRole('alert').filter({ hasText: '暂时无法确认访问权限' })
  async function checkAlert(stage) {
    await screenshot(stage)
    const result = await accessAlert.evaluate(node => {
      // 让浏览器统一处理 rgb / oklch 等颜色语法，再按 sRGB 计算实际标题对比度。
      const ctx = document.createElement('canvas').getContext('2d')
      function luminance(value) {
        ctx.fillStyle = value
        ctx.fillRect(0, 0, 1, 1)
        const [r, g, b] = [...ctx.getImageData(0, 0, 1, 1).data].map(v => {
          const c = v / 255
          return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4
        })
        return r * .2126 + g * .7152 + b * .0722
      }
      const background = luminance(getComputedStyle(node).backgroundColor)
      const title = luminance(getComputedStyle(node.querySelector('h2')).color)
      return { dark: background < .2, ratio: (Math.max(background, title) + .05) / (Math.min(background, title) + .05) }
    })
    assert.equal(result.dark, color === 'dark', stage + ' 错误卡片未跟随主题')
    assert.ok(result.ratio >= 4.5, stage + ' 权限错误标题对比度不足 ' + result.ratio.toFixed(2))
  }
  async function ready(locator) {
    await locator.waitFor()
    await page.locator('.opening-view').waitFor({ state: 'detached' })
    assert.equal(await panel.getAttribute('data-color'), color)
    assert.equal(await page.evaluate(() => window.oldFallback), false)
  }
  async function menu(name) {
    if (width < 992) await page.getByRole('button', { name: '打开导航' }).click()
    await page.getByRole('navigation', { name: 'V2 管理导航' }).filter({ visible: true })
      .getByRole('link', { name, exact: true }).click()
    await page.locator('.ant-drawer-mask:visible').waitFor({ state: 'hidden' })
  }
  try {
    const script = page.waitForRequest(/\/assets\/index-[^/]+\.js$/)
    await page.goto(base + '/v2', { waitUntil: 'commit' })
    await script
    await checkView('html', 'html')
    const auth = page.waitForRequest('**/api/admin/me')
    entry.release()
    await auth
    await checkView('react', 'full')
    if (simulateFirstFailure) {
      firstFailure.release()
      await accessAlert.waitFor()
      assert.equal(await page.locator('.opening-view').count(), 0)
      assert.equal(await panel.count(), 0)
      await checkAlert('initial-retry')
      const second = page.waitForRequest('**/api/admin/me')
      await page.getByRole('button', { name: '重新检查权限' }).click()
      await second
      await checkView('react-retry', 'full')
    }
    const appChunk = page.waitForRequest(/\/assets\/V2App-[^/]+\.js$/)
    firstCheck.release()
    await appChunk
    await checkView('shell', 'full')
    shell.release()
    await checkView('initial-inline', 'panel')
    desk.release()
    await ready(page.locator('.desk-metrics'))
    const chunk = page.waitForRequest(/\/assets\/V2AutomationsPage-[^/]+\.js$/)
    await menu('自动化计划')
    await chunk
    await checkView('lazy', 'panel')
    if (preference === 'system') {
      const changed = system === 'dark' ? 'light' : 'dark'
      await page.emulateMedia({ colorScheme: changed })
      await page.locator('.panel-app[data-color=' + changed + ']').waitFor()
      await checkView('follow', 'panel', changed)
      await page.emulateMedia({ colorScheme: system })
      await page.locator('.panel-app[data-color=' + system + ']').waitFor()
    }
    plans.release()
    await ready(page.locator('.job-automations'))
    authorized = false
    const workspaceCheck = page.waitForRequest('**/api/admin/me')
    await menu('灵犀对话')
    await workspaceCheck
    await checkView('access', 'panel')
    crossCheck.release()
    await ready(accessAlert)
    assert.equal(await page.getByLabel('对话消息').count(), 0)
    await checkAlert('retry')
    const recheck = page.waitForRequest('**/api/admin/me')
    await page.getByRole('button', { name: '重新检查权限' }).click()
    await recheck
    await checkView('checking-again', 'panel')
    retry.release()
    await ready(page.getByLabel('对话消息'))
    await screenshot('ready')
    assert.equal(attempts, admin.length)
    assert.deepEqual(errors, [])
    console.log(width, preference, system, reduce ? '减少动态效果' : '常规动效', '初始页面、懒加载、权限失败重试及页面就绪验证通过')
  } catch (error) {
    console.error(width, preference, errors)
    await screenshot('failure').catch(() => {})
    throw error
  } finally {
    for (const blocker of [entry, shell, desk, plans, ...admin]) blocker.release()
    await page.close()
  }
}

try {
  await verify(1440, 'dark', 'light', false)
  await verify(390, 'light', 'dark', false)
  await verify(1024, 'system', 'light', true)
  await verify(320, 'system', 'dark', true)
} finally {
  await browser.close()
}
