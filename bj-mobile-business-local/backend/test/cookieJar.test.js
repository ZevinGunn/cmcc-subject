import test from 'node:test'
import assert from 'node:assert/strict'
import { setBrowserCookies } from '../src/utils/cookieJar.js'

const cases = [
  [' strict ', 'Strict'], ['LAX', 'Lax'], ['no_restriction', 'None'], ['NONE', 'None'],
  ['unknown', ''], [undefined, ''], ['', ''], [null, ''],
]

test('导入浏览器 Cookie 时统一 SameSite 名称，缺失或未知值保留默认策略', async () => {
  for (const [sameSite, expected] of cases) {
    const calls = []
    await setBrowserCookies({ setCookie: (...args) => calls.push(args) }, [
      { name: 'example', value: 'fixture', sameSite, secure: true, domain: '.example.invalid' },
    ])
    const suffix = expected ? '; SameSite=' + expected : ''
    assert.deepEqual(calls, [['example=fixture; Path=/; Domain=.example.invalid; Secure' + suffix, 'https://example.invalid']])
  }
})
