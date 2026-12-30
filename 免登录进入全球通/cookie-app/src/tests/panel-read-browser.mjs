import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { chromium } from 'playwright'

// 独立挂载真实面板组件。请求由测试控制，包括忽略取消信号的迟到回复。
const result = await build({
  stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
    import { StrictMode, useState } from 'react'
    import { createRoot } from 'react-dom/client'
    import { MemoryRouter } from 'react-router-dom'
    import PanelProvider, { usePanelControls } from './src/v2/components/PanelProvider'
    import { readPool } from './src/v2/lib/numberDirectory'
    import { PanelReadScope, usePanelRead } from './src/v2/lib/usePanelRead'
    import PoolDashboard from './src/v2/pages/workspace/PoolDashboard'
    function DirectoryCount() {
      const { data } = usePanelRead(readPool, { dependsOnAccounts: true })
      return <output data-testid="directory-count">{data?.numbers.length ?? '—'}</output>
    }
    function Test() {
      const [visible, setVisible] = useState(true)
      const [owner, setOwner] = useState('one')
      const { refresh, setIsLive, isLive } = usePanelControls()
      return <PanelReadScope key={owner}>
        {/* 独立挂载时给顶部消息浮层留出位置，窄屏也能用鼠标操作测试按钮。 */}
        <div style={{ paddingTop: 180 }}>
          <button onClick={refresh}>刷新面板</button>
          <button onClick={() => setIsLive(!isLive)}>{isLive ? '暂停' : '恢复'}</button>
          <button onClick={() => setVisible(!visible)}>切页</button>
          <button onClick={() => setOwner('two')}>切换用户</button>
        </div>
        {visible && <><DirectoryCount /><PoolDashboard /></>}
      </PanelReadScope>
    }
    createRoot(document.body.appendChild(document.createElement('div'))).render(
      <StrictMode><MemoryRouter><PanelProvider><Test /></PanelProvider></MemoryRouter></StrictMode>
    )
  ` },
  write: false, bundle: true, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"development"' },
})
const stamp = new Date().toISOString()
const day = new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Shanghai'}).format(Date.now())
const numbers = Array.from({length:160}, (_,i) => ({
  id: 'account-' + i, phoneMasked: '199****' + String(i || 1).padStart(4,'0'), health: 'valid', lingxi: 'valid', welfare: 'valid', recharge: 'unconfirmed',
  checkinToday: i % 2 ? 'unsigned' : 'signed', welfareToday: i % 3 ? 'unknown' : 'completed',
  sources: [{id: 'source-' + i, kind:'module',health:'valid',checkedAt:stamp}],
}))
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
try {
  for (const width of [1440, 360]) {
    const page = await browser.newPage({ viewport: { width, height: 800 } })
    page.setDefaultTimeout(6000)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.route('**/*', route => route.abort())
    await page.evaluate(() => {
      window.requests = []
      window.maintenanceReads = 0
      window.fetch = (path, options) => {
        if (path === '/api/modules/cmcc-1/api/accounts') {
          window.maintenanceReads++
          return Promise.resolve(Response.json({ accounts: [] }))
        }
        return new Promise(reply => requests.push({ path, signal: options.signal, reply }))
      }
      window.visibility = hidden => {
        Object.defineProperty(document, 'hidden', { value: hidden, configurable: true })
        document.dispatchEvent(new Event('visibilitychange'))
        window.dispatchEvent(new Event('focus'))
      }
    })
    await page.addScriptTag({ content: result.outputFiles[0].text })
    const click = name => page.getByRole('button', { name, exact: true }).click()
    const count = () => page.evaluate(() => requests.length)
    const wait = i => page.waitForFunction(n => requests.length >= n, i, { timeout: 3000 })
    const reply = (i, number, status = 200) => page.evaluate(([i, number, status]) => {
      const day = number === '0001' ? '2000-01-01' : new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
      const numbers = [number, '0002'].map(id => ({ id, phoneMasked: '138****' + id,
        checkinToday: 'signed', welfareToday: 'completed', sources: [{ id, kind: 'module' }] }))
      const data = number ? { ok: status === 200, message: '测试失败', data: { numbers, day } } : { actions: [] }
      requests[i].reply(Response.json(data, { status }))
    }, [i, number, status])
    await wait(1)
    await click('切页')
    await click('切页')
    assert.equal(await count(), 1, '两个组件在 StrictMode 和切页时共用一次目录读取')
    assert.equal(await page.evaluate(() => requests[0].path), '/api/workspace/v1/number-pool')
    assert.equal(await page.evaluate(() => maintenanceReads), 1, '保活与目录分别读取，切页不重复请求')
    await reply(0, '0001')
    await page.getByText('138****0001').waitFor()
    assert.equal(await page.getByTestId('directory-count').innerText(), '2')
    const links = name => page.getByRole('link', { name, exact: true })
    assert.equal(await links('签到有礼 待确认').count(), 2, '旧日期的签到不计入今天')
    assert.equal(await links('福利官 待确认').count(), 2)
    await click('138****0001 来源与记录')
    await click('138****0002 来源与记录')
    assert.equal(await count(), 2, '仅展开时加载一次补充记录')
    assert.match(await page.evaluate(() => requests[1].path), /number-activities$/)
    await reply(1, null)
    await click('切页')
    await click('切页')
    await page.getByText('138****0001').waitFor()
    assert.equal(await count(), 2)
    await click('刷新面板')
    await wait(3)
    await click('刷新面板')
    await wait(4)
    assert.ok(await page.evaluate(() => requests[2].signal.aborted))
    await reply(3, '0003')
    await reply(2, '0004')
    await page.getByText('138****0003').waitFor()
    assert.equal(await links('签到有礼 已签到').count(), 2)
    assert.equal(await links('福利官 已完成').count(), 2)
    await click('刷新面板')
    await wait(5)
    await reply(4, '0005', 503)
    await page.locator('.ant-message-error').getByText(/已保留上次读取/).waitFor()
    assert.equal(await page.getByText('138****0003').count(), 1)
    await click('暂停')
    await page.evaluate(() => { visibility(true); visibility(false) })
    assert.equal(await count(), 5, '暂停期间恢复可见不补发')
    await click('恢复')
    await page.evaluate(() => visibility(true))
    await click('刷新面板')
    assert.equal(await count(), 5, '隐藏状态不启动读取')
    await page.evaluate(() => visibility(false))
    await wait(6)
    await reply(5, '0006')
    await page.getByText('138****0006').waitFor()
    assert.equal(await page.getByRole('button', { name: '重试', exact: true }).count(), 0)
    await click('切换用户')
    await wait(7)
    assert.equal(await page.getByText('138****0006').count(), 0, '新面板不得使用上一用户的结果')
    await reply(6, '0007')
    await page.getByText('138****0007').waitFor()
    assert.equal(await count(), 7)
    // 旧目录只在隔离组件中挂载，无需恢复已合并的入口。
    await click('刷新面板')
    await wait(8)
    await page.evaluate(data => requests[7].reply(Response.json({ ok:true, data })), { numbers, day })
    const directory=page.getByLabel('号码状态与活动')
    await directory.getByText('199****0001',{exact:true}).first().waitFor()
    assert.equal(await directory.locator('article').count(),20)
    assert.equal(await directory.getByText('199****0001',{exact:true}).count(),2)
    await directory.locator('article').nth(0).getByRole('link',{name:'签到有礼 已签到'}).waitFor()
    await directory.locator('article').nth(1).getByRole('link',{name:'签到有礼 未签到'}).waitFor()
    await directory.getByLabel('查找号码').fill('0159')
    assert.equal(await directory.locator('article').count(),1)
    await directory.getByLabel('199****0159 来源与记录').click()
    await wait(9)
    await reply(8, null)
    await directory.getByText('暂无可关联的活动记录').waitFor()
    assert.equal(await page.evaluate(() => maintenanceReads), 7, '每轮刷新各一次保活和目录读取，展开历史不触发保活')
    await page.getByRole('alert').first().waitFor({ state: 'hidden', timeout: 8500 })
    assert.equal(await page.getByRole('alert').count(), 0)
    assert.deepEqual(errors, [])
    await page.close()
    console.log(width + 'px 账号读取、切页去重、竞态、失败恢复、暂停与用户隔离通过')
  }
} finally { await browser.close() }
