import assert from 'node:assert/strict'
import test from 'node:test'
import {
  computeActivationCookieValidity,
  computeCookieValid,
  parseActivationPayload,
  parseActivationSummary,
} from '../../shared/accountActivation.js'

test('激活状态保留未知、明确失效和任一成功码优先三个结果', () => {
  assert.equal(computeActivationCookieValidity(), null)
  assert.equal(computeCookieValid(), null)
  for (const [raw, valid] of [
    [{}, null],
    [{ data: null, resultStatus: [] }, null],
    [{ status: null }, false],
    [{ status: '00' }, false],
    [{ resultStatus: { resultCode: 1 } }, false],
    [{ data: { resultCode: '0' } }, false],
    [{ status: 0 }, true],
    [{ status: '0' }, true],
    [{ resultStatus: { resultCode: 0 } }, true],
    [{ status: 1, resultStatus: { resultCode: '0' } }, true],
    [{ status: 1, data: { resultCode: '0000' } }, true],
  ] as const) {
    const text = JSON.stringify(raw)
    assert.equal(computeActivationCookieValidity(parseActivationPayload(text)), valid)
    assert.equal(computeCookieValid(parseActivationSummary(text)), valid)
  }
})

test('存储拒绝数组，页面保留旧版空摘要与数字型 data.resultCode 的展示行为', () => {
  for (const text of ['', 'null', '7', '"text"', '{']) {
    assert.equal(parseActivationPayload(text), undefined)
    assert.equal(parseActivationSummary(text), undefined)
  }
  assert.equal(parseActivationPayload('[]'), undefined)
  assert.deepEqual(parseActivationSummary('[]'), parseActivationSummary('{}'))
  const numeric = '{"data":{"resultCode":0}}'
  assert.equal(computeActivationCookieValidity(parseActivationPayload(numeric)), false)
  assert.equal(computeCookieValid(parseActivationSummary(numeric)), null)
})

test('摘要只投影指定展示字段，存储保留完整对象', () => {
  const input = {
    status: '0', message: '返回', id: 'mock', privateField: 'unused',
    resultStatus: { resultCode: 0, resultDesc: '示例' },
    data: { resultCode: '0000', resultDesc: '完成', oprTime: '12:30',
      resultData: { tariffPackages: '样例', customerAssignment: '归属', brandLevelName: 1, telNumStar: '***' } },
  }
  const text = JSON.stringify(input)
  assert.deepEqual(parseActivationPayload(text), input)
  assert.deepEqual(parseActivationSummary(text), {
    status: '0', message: '返回', id: 'mock', resultStatusCode: 0, resultStatusDesc: '示例',
    dataResultCode: '0000', dataResultDesc: '完成', oprTime: '12:30', tariffPackages: '样例',
    customerAssignment: '归属', brandLevelName: undefined, telNumStar: '***',
  })
})
