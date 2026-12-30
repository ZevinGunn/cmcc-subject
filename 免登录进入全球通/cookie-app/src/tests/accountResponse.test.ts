import assert from 'node:assert/strict'
import test from 'node:test'
import { onlyDigits } from '../lib/accountDisplay'
import { readJsonResponse } from '../lib/accountResponse'

test('登录与账号页保留错误提示差异，控制台不记录正文和业务载荷', async t => {
  const warnings: unknown[][] = []
  t.mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args))
  for (const scope of ['api', 'public-api', 'account-login-api'] as const) {
    const read = (text: string) => readJsonResponse(new Response(text, { status: 502 }), scope)
    const success = { ok: true, data: 0 }
    const denial = { ok: false, message: '拒绝', debug: 'private-data' }
    assert.deepEqual(await read(JSON.stringify(success)), success)
    assert.deepEqual(await read(JSON.stringify(denial)), denial)
    assert.equal((await read('   ')).message, '接口返回为空（HTTP 502）')
    const dialog = scope === 'account-login-api'
    assert.equal((await read('<html>private-data')).message, dialog
      ? '接口返回格式异常（HTTP 502）'
      : '接口临时返回了页面内容（HTTP 502），请稍后重试')
    assert.equal((await read('a  b')).message, dialog
      ? '接口返回格式异常（HTTP 502）'
      : '接口返回格式异常（HTTP 502：a b）')
  }
  assert.equal(warnings.length, 9)
  assert.equal(JSON.stringify(warnings).includes('private-data'), false)
})

test('账号输入只去掉非 ASCII 数字，不自行截断或移除区号', () => {
  assert.equal(onlyDigits('+86 (123) １２ 45-67'), '861234567')
  assert.equal(onlyDigits(''), '')
})
