import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { chromium } from 'playwright'

const base = process.env.WORKSPACE_TEST_BASE || 'http://127.0.0.1:4187'
assert.match(base, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/)
const folder = '/tmp/capp-har-batch'
await fs.mkdir(folder, { recursive: true })
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true })
const accounts = Array.from({ length: 16 }, (_, i) => ({ id: 'fixture-' + i, phoneMasked: '199****' + String(i).padStart(4, '0'), appVersion: 'fixture', encryptionVersion: 14 }))
const captured = index => ({ request: { method: 'POST', url: 'https://client.app.coc.10086.cn/biz-orange/' + (index % 2 ? 'LN/uamrandcodelogin/autoLogin' : 'DN/init/startInit'), postData: { text: 'synthetic-only' } }, response: { status: 200, content: { text: 'synthetic-only' } } })
const file = (n, size = 0) => ({ name: n + '.har', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ unused: 'x'.repeat(size), log: { entries: Array.from({ length: n === 'six' ? 12 : 10 }, (_, i) => captured(i)) } })) })
try {
  for (const width of [1440, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, serviceWorkers: 'block' })
    const calls = new Map(), unexpected = [], verifications = [], removals = []
    let removed = false
    const removalId = 'a'.repeat(32), removalVersion = 'b'.repeat(32)
    page.setDefaultTimeout(10000)
    page.on('pageerror', e => unexpected.push(e.message))
    await page.route('**/*', async route => {
      const req = route.request(), u = new URL(req.url()), path = u.pathname
      if (u.origin !== base) { unexpected.push(path); return route.abort() }
      if (!path.startsWith('/api/')) return route.continue()
      if (path === '/api/modules/cmcc-1/api/accounts') return route.fulfill({ json: { accounts:
        ['native-one', 'native-two'].slice(removed ? 1 : 0).map(id => ({ id, phone_masked: '199****1000', status: 'active' }))
      } })
      if (path === '/api/workspace/v1/number-pool/' + removalId) {
        removals.push(req.postDataJSON())
        assert.equal(req.method(), 'DELETE')
        if (removals.length === 1) return route.fulfill({ status: 409, json: { ok: false, errorCode: 'BUSY', message: '账号正在使用' } })
        removed = true
        return route.fulfill({ json: { ok: true, data: { removed: true, id: removalId } } })
      }
      if (/\/accounts\/fixture-\d+\/refresh$/.test(path)) {
        verifications.push(path)
        assert.equal(req.method(), 'POST')
        const id = path.split('/').at(-2)
        const first = verifications.filter(v => v === path).length === 1
        assert.deepEqual(req.postDataJSON(), { verifyMobileSession: true, revision: first && (id !== 'fixture-11' || width !== 390) ? 1 : 2 })
        const ok = id !== 'fixture-1' || !first
        const account = { ...accounts.find(a => a.id === id), revision: req.postDataJSON().revision + 1, credentialKind: 'mobile_cache', state:ok ? 'ready':'app_ready' }
        const moduleSync = id === 'fixture-11' && width === 1440 && first ? { ok: false, message: '核验后同步未确认' } : undefined
        const activitySync = { ok: id !== 'fixture-1' || !first }
        return route.fulfill({ json: { ok: true, data: { account, verification: { ok, appOk: true }, moduleSync, activitySync } } })
      }
      const data = {
        '/api/admin/me': { admin: { username: '测试' } }, '/api/access-logs/page-view': {},
        '/api/workspace/v1/number-pool': { numbers: [
          { id: removalId, phoneMasked: '199****1000', removalVersion,
            sources: [{ id: 'source-one', kind: 'module', state: 'active', moduleAccountId: 'native-one' }] },
          { id: 'c'.repeat(32), phoneMasked: '199****1000', removalVersion: 'd'.repeat(32),
            sources: [{ id: 'source-two', kind: 'module', state: 'active', moduleAccountId: 'native-two' }] },
        ].slice(removed ? 1 : 0) },
        '/api/workspace/activities-app/integration/number-activities': { actions: [] },
      }[path]
      if (data) return route.fulfill({ json: { ok: true, data } })
      if (path.endsWith('/api/activity-availability')) return route.fulfill({ json: { total: 0, available: 0, activities: {} } })
      const body = req.postDataJSON()
      assert.equal(body.capture.log.entries.length, 32)
      assert.ok(req.postData().length < 10000, '只上传裁剪记录')
      if (path.endsWith('/import-har/preview')) return route.fulfill({ json: { ok: true, data: { accounts } } })
      if (path.endsWith('/import-har')) {
        assert.equal(body.syncModules, true)
        assert.equal(body.deferVerification, true)
        const id = body.selectionId, repeat = calls.has(id)
        calls.set(id, (calls.get(id) || 0) + 1)
        await new Promise(resolve => setTimeout(resolve, 45))
        if (id === 'fixture-0' && !repeat) return route.fulfill({ status: 503, json: { ok: false, message: '合成请求未确认' } })
        return route.fulfill({ json: { ok: true, data: { account: { ...accounts.find(a => a.id === id), revision: repeat && id === 'fixture-11' ? 2 : 1, credentialKind: 'mobile_cache' }, verification: { ok: false, pending: true }, moduleSync: { ok: id !== 'fixture-11' || repeat || width === 1440 } } } })
      }
      unexpected.push(path); return route.abort()
    })
    await page.goto(base + '/v2/workspace/accounts')
    await page.waitForURL(base + '/v2/modules/accounts')
    assert.equal(await page.getByRole('link', { name: '共享目录', exact: true }).count(), 0)
    assert.equal(await page.getByRole('link', { name: '登录与导入', exact: true }).count(), 0)
    assert.equal(await page.getByRole('button', { name: '批量更新 HAR', exact: true }).count(), 0)
    await page.getByRole('button', { name: '导入 HAR 抓包', exact: true }).click()
    assert.equal(await page.locator('iframe[title="账号中心"]').count(), 0)
    const modal = page.getByRole('dialog', { name: '导入与更新账号缓存' })
    const input = page.getByLabel('批量 HAR 文件')
    await input.setInputFiles({ name: 'invalid.har', mimeType: 'application/json', buffer: Buffer.from('{}') })
    await modal.getByRole('alert').waitFor()
    assert.equal(calls.size, 0)
    await input.setInputFiles([file('six', 23 * 1024 * 1024), file('five-a'), file('five-b')])
    await modal.getByText('识别 16 个号码，已选 16 个').waitFor()
    await page.screenshot({ path: folder + '/' + width + '-preview.png', fullPage: true })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    const saveOnly = width === 390
    await modal.getByRole('button', { name: saveOnly ? '仅保存缓存' : '更新并验证', exact: true }).click()
    await page.keyboard.press('Escape')
    await modal.waitFor()
    await modal.getByText(`缓存保存 15 个，App 与灵犀均有效 ${saveOnly ? 0 : 14} 个，账号中心同步 14 个。`).waitFor()
    await modal.getByText('合成请求未确认').waitFor()
    if (!saveOnly) await modal.getByText('有 1 个号码的活动同步未确认，请核对各号码详情。').waitFor()
    if (width === 1440) await modal.getByText('核验后同步未确认').waitFor()
    assert.equal(verifications.length, saveOnly ? 0 : 15)
    await modal.getByRole('button', { name: '重试未完成号码', exact: true }).click()
    if (saveOnly) {
      await modal.getByText('缓存保存 16 个，App 与灵犀均有效 15 个，账号中心同步 16 个。').waitFor()
      assert.equal(verifications.length, 16)
      await modal.getByRole('button', { name: '验证未通过的号码', exact: true }).click()
    }
    await modal.getByText('缓存保存 16 个，App 与灵犀均有效 16 个，账号中心同步 16 个。').waitFor()
    assert.equal(await modal.getByText(/个号码的活动同步未确认/).count(), 0)
    for (const row of accounts) assert.equal(calls.get(row.id), ['fixture-0', 'fixture-11'].includes(row.id) ? 2 : 1)
    assert.equal(verifications.length, 17)
    assert.ok(verifications.at(-1).endsWith('/fixture-1/refresh'))
    assert.equal(new Set(verifications).size, 16)
    assert.equal([...calls.values()].reduce((a, b) => a + b, 0), 18)
    assert.deepEqual(unexpected, [])
    await page.screenshot({ path: folder + '/' + width + '-result.png', fullPage: true })
    await modal.locator('button.ant-modal-close').waitFor()
    await page.keyboard.press('Escape')
    await modal.waitFor({ state: 'hidden' })
    const removal = page.getByRole('dialog', { name: '删除账号' })
    const removeButtons = page.getByRole('button', { name: '删除账号 199****1000', exact: true })
    await removeButtons.first().click()
    await removal.getByText('199****1000', { exact: true }).waitFor()
    await removal.getByRole('button', { name: /取\s*消/ }).click()
    assert.equal(removals.length, 0)
    await removeButtons.first().click()
    await removal.getByRole('button', { name: '确认删除' }).click()
    await removal.waitFor({ state: 'hidden' })
    await page.getByText('账号正在使用').waitFor()
    await removeButtons.first().click()
    await removal.getByRole('button', { name: '确认删除' }).click()
    await removal.waitFor({ state: 'hidden' })
    assert.deepEqual(removals, [{ version: removalVersion }, { version: removalVersion }])
    await removeButtons.nth(1).waitFor({ state: 'detached' })
    assert.equal(await removeButtons.count(), 1)
    assert.deepEqual(unexpected, [])
    await page.close()
    console.log(width, '多文件、大文件裁剪、16号、部分失败、定向重试和防重复通过')
  }
} finally { await browser.close() }
