import test from 'node:test'
import assert from 'node:assert/strict'
import { AigouOrderError as PublicError } from '../services/aigouBusinessOrder.js'
import { AigouOrderError, parseJson, resultCode, resultMessage, text, tryParseJson } from '../services/aigouResponse.js'

test('购物车与订单只接受对象响应，保留公开异常类型和状态', () => {
  assert.equal(PublicError, AigouOrderError)
  assert.deepEqual(parseJson(' {"ok":false,"items":[1]} '), { ok: false, items: [1] })
  assert.equal(text(null), '')
  assert.equal(text(0), '0')
  assert.equal(text('  a '), 'a')
  for (const payload of ['[]', 'null', 'true', '9', '""', 'not-json', '']) {
    assert.equal(tryParseJson(payload), undefined)
    assert.throws(() => parseJson(payload), error => error instanceof PublicError
      && error.status === 502 && error.code === 'INVALID_UPSTREAM_RESPONSE'
      && error.message === '爱购商城返回了无法解析的响应')
  }
})

test('会话可跳过非对象响应，业务码和提示保留原字段顺序', () => {
  const payload = tryParseJson('{"resultCode":0,"code":1,"msg":"  ","message":"next"}')
  assert.equal(resultCode(payload), '0')
  assert.equal(resultCode({ code: ' A ' }), 'A')
  assert.equal(resultCode(undefined), '')
  assert.equal(resultMessage(payload, '空值'), '空值')
  assert.equal(resultMessage({ message: ' 说明 ', resultMsg: '详情' }, '空值'), '说明')
  assert.equal(resultMessage({ resultMsg: '详情' }, '空值'), '详情')
  assert.equal(resultMessage(undefined, '空值'), '空值')
})
