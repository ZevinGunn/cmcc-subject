import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { WorkspaceRichText, WorkspaceCardList, normalizeReplyText, safeReplyLink } from '../v2/pages/workspace/WorkspaceReply'
import { filterWorkspaceCapture, MOBILE_CAPTURE_ORIGIN, MOBILE_CAPTURE_PATHS } from '../../shared/workspaceCapture'

const source = '您好，**本月账单**合计 **123.45** 元。\n1.<b>套餐费用 23.45 元</b>\n&#x20; ●服务一 10.00 元\n ●服务二 13.45 元\n\n---\n# 明日活动推荐\n明天记得来看看。<br>欢迎咨询。\n\n| 项目 | 金额 |\n| --- | --- |\n| 套餐 | 23.45 |'
const html = renderToStaticMarkup(<WorkspaceRichText text={source} />)
for (const pattern of [/<strong[^>]*>本月账单<\/strong>/, /<strong[^>]*>套餐费用 23.45 元<\/strong>/, /<ol/, /<ul/, /<h3[^>]*>明日活动推荐<\/h3>/, /<hr/, /<br/, /<table/]) assert.match(html, pattern)
assert.ok(!html.includes('**') && !html.includes('&lt;b&gt;') && !html.includes('&#x20;'))
assert.equal(normalizeReplyText('```text\n● literal\n1.**literal**\n```'), '```text\n● literal\n1.**literal**\n```')

const hostile = '<script>window.__injected=1</script><iframe src="https://evil.invalid"></iframe><img src="https://evil.invalid/track" onerror="boom()"><b onclick="boom()">正常文字</b><a href="javascript:alert(1)">危险链接</a><card>{"token":"fixture-private-card"}</card> **正常强调**'
for (const sample of [hostile, ...Array.from({ length: hostile.length }, (_, i) => hostile.slice(0, i))]) {
  const rendered = renderToStaticMarkup(<WorkspaceRichText text={sample} />)
  assert.ok(!/<(?:script|iframe|img|form|svg)\b/i.test(rendered))
  assert.ok(!/<[^>]+\s(?:onclick|onerror)=|href="javascript:/i.test(rendered))
  assert.ok(!rendered.includes('fixture-private-card'))
}
assert.equal(safeReplyLink('javascript:alert(1)'), '')
assert.equal(safeReplyLink('https://wx.10086.cn/?authCode=fixture-private'), '')
assert.equal(safeReplyLink('https://wx.10086.cn.evil.invalid/'), '')
assert.equal(safeReplyLink('https://wx.10086.cn/help'), 'https://wx.10086.cn/help')
const cards = renderToStaticMarkup(<WorkspaceCardList total={3} cards={[{ kind: 'comparison', title: '数据对比', items: [{ label: '上月', value: '12.00' }, { label: '本月', value: '23.00' }] }, { kind: 'suggestion', title: '查询账单' }]} />)
assert.match(cards, /数据对比/); assert.match(cards, /<dl/); assert.match(cards, /相关问题（1）/); assert.match(cards, /另有 1 项官方交互内容/)
assert.ok(!cards.includes('<button') && !cards.includes('href='))

const entry = (path: string) => ({ request: { method: 'POST', url: MOBILE_CAPTURE_ORIGIN + path, headers: [{ name: 'User-Agent', value: 'fixture' }, { name: 'Authorization', value: 'fixture-private-extra' }], postData: { text: 'fixture-cipher' }, cookies: ['private'] }, response: { status: 200, headers: [{ name: 'Set-Cookie', value: 'fixture-required-cookie' }], content: { text: 'fixture-response' }, cookies: ['private'] }, comment: 'fixture-private-extra' })
const filtered = filterWorkspaceCapture({ log: { entries: [...MOBILE_CAPTURE_PATHS.map(entry), { ...entry(MOBILE_CAPTURE_PATHS[0]), request: { method: 'POST', url: 'https://evil.invalid/business', postData: { text: 'fixture-private-extra' } } }] } })
assert.equal(filtered.entryCount, MOBILE_CAPTURE_PATHS.length)
const tolerant = filterWorkspaceCapture({ log: { entries: MOBILE_CAPTURE_PATHS.map((path, index) => ({ ...entry(path), request: { ...entry(path).request, method: index === 0 ? 'post' : 'POST', url: MOBILE_CAPTURE_ORIGIN + path + (index === 0 ? '/?client=ios' : '?channel=app') } })) } })
assert.equal(tolerant.entryCount, MOBILE_CAPTURE_PATHS.length)
assert.ok(!JSON.stringify(filtered.capture).includes('fixture-private-extra'))
assert.ok(JSON.stringify(filtered.capture).includes('fixture-required-cookie'))
assert.throws(() => filterWorkspaceCapture({ log: { entries: [] } }), /没有找到/)
assert.throws(() => filterWorkspaceCapture({ log: { entries: Array.from({ length: 129 }, () => entry(MOBILE_CAPTURE_PATHS[0])) } }), /记录过多/)
assert.throws(() => filterWorkspaceCapture({ log: { entries: [{ ...entry(MOBILE_CAPTURE_PATHS[0]), response: { content: { text: 'x'.repeat(512 * 1024) } } }] } }), /512 KB/)
console.log('工作台混合格式、流式前缀、卡片摘要与 HAR 裁剪验证通过')
