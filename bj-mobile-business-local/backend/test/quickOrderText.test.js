import test from 'node:test'
import assert from 'node:assert/strict'
import { cloudComputerInternals } from '../src/services/quickOrders/adapters/cloudComputer.js'
import { xywInternals } from '../src/services/quickOrders/adapters/xyw.js'

for (const [name, adapter] of Object.entries({ cloudComputer: cloudComputerInternals, xyw: xywInternals })) {
  test(`${name} 商品说明与协议正文保留分行和原有实体处理顺序`, () => {
    const { htmlToText } = adapter
    assert.equal(htmlToText('  <p>第一项&nbsp;  内容</p><div>第二项<BR />时间</div><li>备注</li> '),
      '第一项 内容\n第二项\n时间\n备注')
    assert.equal(htmlToText('&amp;lt;样例&amp;gt; &amp; &nbsp; END'), '<样例> & END')
    assert.equal(htmlToText('首行\n\n\n  末行'), '首行\n末行')
  })

  test(`${name} 在去标签前按 30000 字符截断，保留空值及数字语义`, () => {
    const { htmlToText } = adapter
    assert.equal(htmlToText(null), '')
    assert.equal(htmlToText(undefined), '')
    assert.equal(htmlToText(0), '0')
    const prefix = '文'.repeat(29997)
    assert.equal(htmlToText('  <b>' + prefix + '尾'), prefix)
  })
}

test('云电脑与 XYW 共用同一个协议文本转换函数', () => {
  assert.equal(cloudComputerInternals.htmlToText, xywInternals.htmlToText)
})
